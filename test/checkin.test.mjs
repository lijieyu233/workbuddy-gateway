// 签到：状态解析 + 重复签到不该报错 + 已签到不重复领取。
//
// 实测事实（2026-11-18）：
//   状态接口 POST /v2/billing/meter/checkin-activity-status
//     返回 { code, msg, data: { today_checked_in, streak_days, daily_credit, ... } }
//   签到接口 POST /v2/billing/meter/daily-checkin
//     已签到时返回 400 + code 10001「今天已签到，请明天再来」
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workdir = mkdtempSync(join(tmpdir(), 'wbgw-checkin-'));
process.env.WORKBUDDY_GATEWAY_HOME = workdir;

const { Upstream, billingHeaders, CLIENT_UA } = await import('../src/upstream.js');
const { normalizeConfig } = await import('../src/config.js');
const { Pool } = await import('../src/pool.js');
const { createGateway } = await import('../src/server.js');

/** 造一个只回放指定响应的 Upstream 替身（不打真实上游）。 */
function fakeUpstream(responses) {
  let call = 0;
  return new Upstream({
    fetchImpl: async () => {
      const spec = responses[Math.min(call, responses.length - 1)];
      call += 1;
      return {
        ok: spec.status >= 200 && spec.status < 300,
        status: spec.status,
        text: async () => JSON.stringify(spec.body),
        json: async () => spec.body,
      };
    },
  });
}

const ACCOUNT = { accessToken: 't', refreshToken: '', domain: 'www.workbuddy.cn', uid: 'u' };

test('签到状态：把 data 里的字段挑出来，面板才读得到', async () => {
  // 踩过的坑：把整包 {code,msg,data} 原样返回，面板读 checkin.today_checked_in
  // 永远是 undefined，界面上签到列一直是「—」。
  const upstream = fakeUpstream([{
    status: 200,
    body: {
      code: 0,
      msg: 'OK',
      data: {
        active: true,
        today_checked_in: true,
        streak_days: 47,
        daily_credit: 100,
        today_credit: 100,
        is_streak_day: false,
        next_streak_day: 3,
        streak_bonus_credit: 0,
        checkin_dates: ['2026-11-18'],
      },
    },
  }]);
  const status = await upstream.fetchCheckin(ACCOUNT);
  assert.equal(status.today_checked_in, true);
  assert.equal(status.streak_days, 47);
  assert.equal(status.daily_credit, 100);
  assert.equal(status.today_credit, 100);
  assert.equal(status.is_streak_day, false);
  assert.equal(status.next_streak_day, 3);
  assert.ok(status.checkedAt > 0);
  // 不该把上游的整个 data 原样塞进来（里面还有几十个日期字符串）
  assert.equal('checkin_dates' in status, false);
});

test('签到状态：上游没给 data 时返回 undefined，不编一个假的', async () => {
  const upstream = fakeUpstream([{ status: 200, body: { code: 0, msg: 'OK' } }]);
  assert.equal(await upstream.fetchCheckin(ACCOUNT), undefined);
});

test('重复签到（10001）当成功处理，不算错误', async () => {
  // 这是最重要的一条：已签到是正常结果，显示成红色报错会让用户以为出问题了。
  const upstream = fakeUpstream([{
    status: 400,
    body: { code: 10001, msg: '今天已签到，请明天再来' },
  }]);
  const result = await upstream.checkin(ACCOUNT);
  assert.equal(result.ok, true, '已签到必须算成功');
  assert.equal(result.alreadyCheckedIn, true);
  assert.match(result.message, /已签到/);
});

test('签到成功：解析出领到的积分与连续天数', async () => {
  const upstream = fakeUpstream([{
    status: 200,
    body: { code: 0, msg: '签到成功', data: { credit: 100, streak_days: 48, streak_bonus_credit: 50 } },
  }]);
  const result = await upstream.checkin(ACCOUNT);
  assert.equal(result.ok, true);
  assert.equal(result.alreadyCheckedIn, false);
  assert.equal(result.credit, 100);
  assert.equal(result.streakDays, 48);
  assert.equal(result.streakBonusCredit, 50);
});

test('签到成功但只有 today_credit 字段时也要能读', async () => {
  const upstream = fakeUpstream([{
    status: 200,
    body: { code: 0, msg: 'OK', data: { today_credit: 100, streak_days: 5 } },
  }]);
  const result = await upstream.checkin(ACCOUNT);
  assert.equal(result.credit, 100);
  assert.equal(result.streakDays, 5);
});

test('真正的签到失败要如实报错，不能吞掉', async () => {
  const upstream = fakeUpstream([{
    status: 400,
    body: { code: 12345, msg: '签到活动已结束' },
  }]);
  const result = await upstream.checkin(ACCOUNT);
  assert.equal(result.ok, false);
  assert.equal(result.code, 12345);
  assert.match(result.message, /已结束/);
});

test('网络异常返回 ok:false 而不是抛出去', async () => {
  const upstream = new Upstream({
    fetchImpl: async () => { throw new Error('socket hang up'); },
  });
  const result = await upstream.checkin(ACCOUNT);
  assert.equal(result.ok, false);
  assert.match(result.message, /网络错误/);
});

test('billingHeaders 继承官方渠道请求头且 checkin 能剥离 HTML 401', async () => {
  const headers = billingHeaders(ACCOUNT);
  assert.equal(headers.Authorization, 'Bearer t');
  assert.equal(headers['User-Agent'], CLIENT_UA);
  assert.equal(headers['X-Requested-With'], 'XMLHttpRequest');
  assert.equal(headers['X-Product'], 'SaaS');
  assert.ok(headers.Origin);
  assert.ok(headers.Referer);

  const upstream = new Upstream({
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => '<html><head><title>401 Authorization Required</title></head><body><h1>401 Authorization Required</h1></body></html>',
    }),
  });
  const res = await upstream.checkin(ACCOUNT);
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
  assert.equal(res.message.includes('<html>'), false);
  assert.match(res.message, /401 Authorization Required/);
});

test('Pool.checkin 遇 401（本地未过期）自动强刷 refreshToken、重试签到并清错落盘', async () => {
  const config = normalizeConfig({ port: 0 });
  const pool = new Pool(config);
  pool.store.accounts = [{
    id: 'a0000001',
    uid: 'u-401',
    nickname: '测试号',
    domain: 'www.workbuddy.cn',
    accessToken: 'expired-on-server',
    refreshToken: 'valid-refresh-token',
    expiresAtMs: Date.now() + 30 * 86_400_000,
    refreshExpiresAtMs: Date.now() + 31 * 86_400_000,
    accountType: 'personal',
    stats: { requests: 0, failures: 0, credits: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }];
  pool.reindex();
  pool.markFailure(pool.get('a0000001'), { kind: 'auth', retryable: false }, 'HTTP 401');

  let refreshCalls = 0;
  let checkinTokens = [];
  pool.upstream = new Upstream({
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1;
        assert.equal(init.headers['X-Refresh-Token'], 'valid-refresh-token');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            code: 0,
            data: { accessToken: 'fresh-access-token', refreshToken: 'fresh-refresh-token', expiresIn: 86400, refreshExpiresIn: 172800 },
          }),
        };
      }
      if (url.endsWith('/v2/billing/meter/daily-checkin')) {
        checkinTokens.push(init.headers.Authorization);
        if (init.headers.Authorization === 'Bearer expired-on-server') {
          return { ok: false, status: 401, text: async () => '<html><title>401 Authorization Required</title></html>' };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, msg: '签到成功', data: { credit: 100, streak_days: 61 } }) };
      }
      if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
        assert.equal(init.headers.Authorization, 'Bearer fresh-access-token');
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { today_checked_in: true, streak_days: 61, daily_credit: 100 } }) };
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const result = await pool.checkin('a0000001');
  assert.equal(result.ok, true);
  assert.equal(result.streakDays, 61);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(checkinTokens, ['Bearer expired-on-server', 'Bearer fresh-access-token']);

  // 验证落盘与重启恢复
  const freshPool = new Pool(config);
  const acc = freshPool.get('a0000001');
  assert.equal(acc.accessToken, 'fresh-access-token');
  assert.equal(acc.refreshToken, 'fresh-refresh-token');
  assert.equal(acc.checkin?.today_checked_in, true);
  assert.equal(acc.checkin?.streak_days, 61);
  assert.equal(freshPool.runtimeOf('a0000001').lastError, '');
});

test('Pool.checkin 与 /reset 在 refreshToken 也失效时保留错误不假清错', async (t) => {
  const config = normalizeConfig({ port: 0 });
  const pool = new Pool(config);
  pool.store.accounts = [{
    id: 'dead000001',
    uid: 'u-dead',
    nickname: '失效号',
    domain: 'www.workbuddy.cn',
    accessToken: 'dead-access',
    refreshToken: 'dead-refresh',
    expiresAtMs: Date.now() + 86_400_000,
    accountType: 'personal',
    stats: { requests: 0, failures: 0, credits: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }];
  pool.reindex();
  pool.upstream = new Upstream({
    fetchImpl: async (url) => {
      if (url.endsWith('/v2/plugin/auth/token/refresh')) {
        return { ok: false, status: 401, text: async () => JSON.stringify({ code: 401, msg: 'refresh token expired' }) };
      }
      return { ok: false, status: 401, text: async () => '<html><title>401 Authorization Required</title></html>' };
    },
  });

  const checkinRes = await pool.checkin('dead000001');
  assert.equal(checkinRes.ok, false);
  assert.equal(checkinRes.needsRelogin, true);
  assert.match(checkinRes.message, /自动续期失败/);
  assert.match(pool.runtimeOf('dead000001').lastError, /自动续期失败/);

  const { server } = createGateway({ config, pool });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const resetRes = await fetch(`${base}/api/accounts/dead000001/reset`, { method: 'POST', body: '{}' });
  assert.equal(resetRes.status, 200);
  const resetBody = await resetRes.json();
  assert.equal(resetBody.refreshed, false);
  assert.equal(resetBody.clearedError, false);
  assert.match(resetBody.refreshError, /refresh token expired/);
  assert.ok(pool.runtimeOf('dead000001').lastError, '刷新失败后错误状态必须保留');
});

test('POST /api/checkin/refresh 遇 401 单飞续期并同时刷新余额与签到状态', async (t) => {
  const config = normalizeConfig({ port: 0 });
  const pool = new Pool(config);
  pool.store.accounts = [{
    id: 'b0000001',
    uid: 'u-sync',
    nickname: '同步号',
    domain: 'www.workbuddy.cn',
    accessToken: 'stale-token',
    refreshToken: 'good-refresh',
    expiresAtMs: Date.now() + 86_400_000,
    accountType: 'personal',
    stats: { requests: 0, failures: 0, credits: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }];
  pool.reindex();

  let refreshCalls = 0;
  pool.upstream = new Upstream({
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ code: 0, data: { accessToken: 'renewed-token', refreshToken: 'good-refresh-2', expiresIn: 3600 } }),
        };
      }
      if (init.headers.Authorization === 'Bearer stale-token') {
        return { ok: false, status: 401, text: async () => '<html><title>401 Authorization Required</title></html>' };
      }
      if (url.endsWith('/v2/billing/meter/get-user-resource')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [{ CycleCapacityRemain: '123.5', CycleCapacitySize: '500' }] } } } }),
        };
      }
      if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ code: 0, data: { today_checked_in: false, streak_days: 66 } }),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const { server } = createGateway({ config, pool });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    rmSync(workdir, { recursive: true, force: true });
  });

  const res = await fetch(`${base}/api/checkin/refresh`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(refreshCalls, 1, '并发查余额与签到遇到 401 时只能打一次 refreshToken');
  assert.equal(body.results[0].ok, true);
  assert.equal(body.results[0].todayCheckedIn, false);
  assert.equal(body.results[0].credits.remaining, 123.5);
  assert.equal(pool.get('b0000001').credits.remaining, 123.5);
  assert.equal(pool.get('b0000001').checkin.streak_days, 66);
});
