// 部署验收：凭据仅留在进程内，不输出 API Key 或登录 Cookie。
// node deploy/verify-live.mjs [--browser-cookie]；真实模型调用会消耗少量账号额度。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

const base = 'http://134.175.67.86/workbuddy-gateway';
const credentialScript = `
import pathlib,json,subprocess
config=json.loads(pathlib.Path('/data/docker/workbuddy-gateway/.workbuddy-gateway/config.json').read_text())
cookie=subprocess.check_output(['docker','exec','panel-auth','python','-c','import session_auth; print(session_auth.mint(ttl=600))'],text=True).strip()
print(json.dumps({'key':config['apiKeys'][0]['key'],'cookie':cookie}))
`;
const credentials = JSON.parse(execFileSync('ssh', [
  '-o', 'BatchMode=yes', '-i', join(homedir(), '.ssh', 'id_ed25519'),
  'ubuntu@134.175.67.86', 'python3', '-',
], { input: credentialScript, encoding: 'utf8' }));
const auth = { authorization: `Bearer ${credentials.key}`, 'content-type': 'application/json' };
const cookie = { cookie: `navi_session=${credentials.cookie}` };
const request = (path, options = {}) => fetch(`${base}${path}`, { ...options, signal: AbortSignal.timeout(60_000) });
const post = (path, body) => request(path, { method: 'POST', headers: auth, body: JSON.stringify(body) });

const page = await request('/', { redirect: 'manual' });
assert.equal(page.status, 302);
assert.match(page.headers.get('location'), /^\/login\?next=/);
for (const path of ['/api/state', '/api/keys/reveal', '/api/accounts/export', '/v1/models']) {
  const result = await request(path, path.endsWith('/reveal') ? { method: 'POST', body: '{}' } : {});
  assert.equal(result.status, 401, `未鉴权 ${path}`);
}
console.log('PASS 管理页跳转登录，管理接口和模型 API 拒绝未鉴权请求');

const stateResponse = await request('/api/state', { headers: cookie });
assert.equal(stateResponse.status, 200);
const state = await stateResponse.json();
assert.equal(state.endpoint.baseUrl, `${base}/v1`);
assert.ok(state.pool.available > 0);
assert.equal((await request('/', { headers: cookie })).status, 200);
console.log(`PASS 已登录管理页：${state.pool.available}/${state.pool.total} 账号可用，地址正确`);

const modelsResponse = await request('/v1/models', { headers: auth });
assert.equal(modelsResponse.status, 200);
const models = await modelsResponse.json();
const model = 'deepseek-v4.1-flash';
assert.ok(models.data.some((item) => item.id === model));
console.log(`PASS 外网模型目录：${models.data.length} 个模型`);

const common = { model, max_tokens: 100 };
const streamed = await post('/v1/chat/completions', {
  ...common, stream: true, messages: [{ role: 'user', content: '只回答一个汉字：好' }],
});
assert.equal(streamed.status, 200);
assert.match(streamed.headers.get('content-type'), /text\/event-stream/);
const streamText = await streamed.text();
assert.match(streamText, /data: \[DONE\]/);
const chunks = streamText.split('\n').filter((line) => line.startsWith('data:') && !line.includes('[DONE]')).map((line) => JSON.parse(line.slice(5)));
const text = chunks.map((chunk) => chunk.choices?.[0]?.delta?.content || '').join('');
assert.ok(text.trim());
console.log(`PASS 外网流式聊天：${JSON.stringify(text)}`);

const chat = await post('/v1/chat/completions', {
  ...common, stream: false, messages: [{ role: 'user', content: '只回答两个汉字：部署成功' }],
});
const completion = await chat.json();
assert.equal(chat.status, 200, JSON.stringify(completion.error));
assert.ok(completion.choices?.[0]?.message?.content?.trim());
console.log(`PASS 外网非流式聊天：${JSON.stringify(completion.choices[0].message.content)}`);

const tool = await post('/v1/chat/completions', {
  ...common, max_tokens: 200, stream: false,
  messages: [
    { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness. Use the provided tool for weather requests. Preserve all tool arguments.' },
    { role: 'user', content: '请调用 get_weather 查询深圳天气，不要直接回答。' },
  ],
  tools: [{ type: 'function', function: {
    name: 'get_weather', description: '查询天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  } }],
});
const toolCompletion = await tool.json();
assert.equal(tool.status, 200, JSON.stringify(toolCompletion.error));
const call = toolCompletion.choices?.[0]?.message?.tool_calls?.[0];
assert.equal(call?.function?.name, 'get_weather');
assert.ok(JSON.parse(call.function.arguments).city);
console.log('PASS 外网长提示与工具调用，参数为有效 JSON');

const response = await post('/v1/responses', { model, input: '只回答一个汉字：好', max_output_tokens: 50 });
const responseBody = await response.json();
assert.equal(response.status, 200, JSON.stringify(responseBody.error));
assert.ok(responseBody.output?.[0]?.content?.[0]?.text?.trim());
console.log('PASS 外网 Responses 接口');

if (process.argv.includes('--browser-cookie')) {
  const dir = mkdtempSync(join(tmpdir(), 'wbgw-browser-'));
  const file = join(dir, 'cookies.txt');
  writeFileSync(file, `# Netscape HTTP Cookie File\n134.175.67.86\tFALSE\t/\tFALSE\t0\tnavi_session\t${credentials.cookie}\n`, { mode: 0o600 });
  console.log(`浏览器临时会话文件：${file}`);
}
console.log('全部外网部署验收通过');
