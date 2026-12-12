const { randomBytes, randomInt, createHash, scrypt, timingSafeEqual } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync, renameSync } = require('node:fs');
const { join } = require('node:path');
const { promisify } = require('node:util');

const derive = promisify(scrypt);
const directory = process.env.JIJIKING_AUTH_DIR || process.env.STATE_DIRECTORY || join(__dirname, '.accounts');
const beta = process.env.JIJIKING_BETA === '1';
const file = join(directory, beta ? 'beta-accounts.json' : 'accounts.json');
const cookieName = beta ? 'jijiking_beta_account' : 'jijiking_account';
const lifetime = 7 * 86400;
let db;
try {
  db = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  db = { accounts: [], sessions: [] };
}

function save(next) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = file + '.tmp';
  writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
  renameSync(temp, file);
  db = next;
}

const profile = account => ({ username: account?.username ?? null, avatar: account?.avatar ?? null });
const digest = token => createHash('sha256').update(token).digest('hex');
let windowStart = 0;
let attempts = 0;

function sessionFor(req, now = Date.now()) {
  const raw = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + cookieName + '=([a-f0-9]{64})(?:;|$)'))?.[1];
  const key = raw && digest(raw);
  return { key, session: db.sessions.find(s => s.key === key && s.expires > now) };
}
const accountFor = req => db.accounts.find(a => a.username === sessionFor(req).session?.username);
const initialDiamonds = 10;
const balance = account => initialDiamonds - (account.aiHistory?.length || 0);
function modelKey() {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir) {
    try { return readFileSync(join(dir,'ark-api-key'),'utf8').trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return process.env.JIJIKING_ARK_API_KEY?.trim();
}
const arkKey = modelKey();
const arkModel = process.env.JIJIKING_ARK_MODEL?.trim();
const aiEnabled = Boolean(arkKey && arkModel);
const aiWork = new Set();
const status = (account) => ({
  available: aiEnabled, diamonds: account ? balance(account) : null,
  drafts: account?.aiDrafts || {}
});
const ruleOk = r => r && typeof r === 'object' && !Array.isArray(r) &&
  Object.keys(r).length === 3 && ['trend','reverse','hold'].includes(r.type) &&
  Number.isFinite(r.threshold) && r.threshold >= 0 && r.threshold <= 1 &&
  Number.isFinite(r.leverage) && r.leverage >= 1 && r.leverage <= 5 &&
  (r.type !== 'hold' || (r.threshold === 0 && r.leverage === 1));

async function arkDraft(prompt, previous) {
  const response = await fetch('https://ark.cn-beijing.volces.com/api/v3/chat/completions', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(20000),
    headers:{ Authorization:'Bearer '+arkKey, 'Content-Type':'application/json' },
    body:JSON.stringify({model:arkModel, max_tokens:220, thinking:{type:'disabled'},
      response_format:{type:'json_object'},
      messages:[{role:'system',content:
        '你是模拟游戏的策略配置转换器。只输出 JSON。游戏只支持 trend（最近最多10秒涨跌顺势）、reverse（同一涨跌幅反向）、hold（不交易）。可调字段严格为 type, threshold, leverage；threshold 为小数涨跌幅0到1（0.3%写0.003），leverage 1到5；hold 必须用 threshold 0、leverage 1。修改时保留未提及字段。生成时只在用户未指定阈值或杠杆时默认0.002和2。请求有不支持或不明确的交易规则、代码、其它指标、真实交易或非策略内容时只返回 {"unsupported":true}。不要假装支持，不要输出代码。'},
      {role:'user',content:JSON.stringify({prompt,previous})}]})
  });
  if (!response.ok) { await response.body?.cancel(); throw Error('provider status'); }
  const choice = (await response.json()).choices?.[0];
  if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') throw Error('incomplete');
  return JSON.parse(choice.message.content);
}
async function workshopAI(req, res, body, reply) {
  const account = accountFor(req);
  if (req.method === 'GET') return reply(res,200,status(account));
  if (req.method !== 'POST') return reply(res,405,{error:'请求方式有误'});
  if (!account) return reply(res,401,{error:'请先登录测试账号'});
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    return reply(res,415,{error:'请求格式有误'});
  const input = await body(req);
  const {slot, mode, requestId} = input || {};
  const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
  if (![0,1,2].includes(slot) || !['create','edit'].includes(mode) ||
      typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId) ||
      !prompt || prompt.length > 400 || (mode === 'edit' && !ruleOk(input.previous)))
    return reply(res,400,{error:'请选择方案，并输入不超过 400 字的有效策略描述'});
  const current = accountFor(req);
  if (current?.id !== account.id) return reply(res,401,{error:'请重新登录'});
  const fingerprint = digest(JSON.stringify([slot,mode,prompt,input.previous]));
  const prior = current.aiHistory?.find(x => x.requestId === requestId);
  if (prior) return prior.fingerprint === fingerprint
    ? reply(res,200,{...status(current), draft:prior.draft})
    : reply(res,409,{error:'请求已变更，请重新提交'});
  if (!aiEnabled) return reply(res,503,{error:'AI 模型尚未接通，未扣钻石'});
  if (balance(current) <= 0) return reply(res,409,{error:'钻石已用完'});
  if (aiWork.has(current.id) || aiWork.size >= 3) return reply(res,429,{error:'正在处理策略，请稍后再试'});
  const day = new Date(Date.now()+8*3600000).toISOString().slice(0,10);
  const count = db.aiCalls?.day === day ? db.aiCalls.count : 0;
  // All attempts count toward the provider budget, including failures and requests from new accounts.
  if (count >= 30) return reply(res,429,{error:'测试版今日 AI 名额已用完，请明天再试'});
  aiWork.add(current.id);
  try {
    save({...db,aiCalls:{day,count:count+1}});
    const draft = await arkDraft(prompt, mode === 'edit' ? input.previous : null);
    if (draft?.unsupported === true) return reply(res,422,{error:'暂不支持这条规则，未扣钻石。可试试顺势、反转或空仓。'});
    if (!ruleOk(draft)) return reply(res,502,{error:'AI 没有返回有效策略，未扣钻石'});
    const latest = accountFor(req);
    if (latest?.id !== current.id) return reply(res,401,{error:'登录已失效，未扣钻石'});
    const updated = {...latest,aiDrafts:{...latest.aiDrafts,[slot]:draft},
      aiHistory:[...(latest.aiHistory||[]),{requestId,fingerprint,draft}]};
    save({...db,accounts:db.accounts.map(a=>a.id === latest.id ? updated : a)});
    return reply(res,200,{...status(updated),draft});
  } catch {
    return reply(res,502,{error:'AI 暂时不可用，未扣钻石，请稍后重试'});
  } finally { aiWork.delete(current.id); }
}

async function auth(req, res, path, body, reply) {
  const now = Date.now();
  const { key, session } = sessionFor(req, now);
  if (path === '/api/auth/me' && req.method === 'GET') {
    const account = session && db.accounts.find(a => a.username === session.username);
    return reply(res, 200, profile(account));
  }
  if (req.method !== 'POST' || !['login', 'register', 'logout'].some(action => path === '/api/auth/' + action)) {
    return reply(res, 404, { error: '页面不存在' });
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    return reply(res, 415, { error: '请求格式有误' });
  }
  const scope = '; Path=' + (beta ? '/jijiking/beta/' : '/') + '; HttpOnly; SameSite=Strict; Secure';
  if (path.endsWith('/logout')) {
    if (session) save({ ...db, sessions: db.sessions.filter(s => s.key !== key) });
    res.setHeader('Set-Cookie', cookieName + '=; Max-Age=0' + scope);
    return reply(res, 200, { username: null });
  }
  if (now - windowStart >= 60000) {
    windowStart = now;
    attempts = 0;
  }
  if (++attempts > 30) return reply(res, 429, { error: '请求太频繁，请稍后再试' });
  const data = await body(req);
  const username = typeof data?.username === 'string' ? data.username.trim() : '';
  const password = data?.password;
  if (!/^[a-zA-Z0-9_]{3,24}$/.test(username) || typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return reply(res, 400, { error: '用户名须为 3–24 位字母、数字或下划线，密码须为 8–128 位' });
  }
  const id = username.toLowerCase();
  const registering = path.endsWith('/register');
  let account = db.accounts.find(a => a.id === id);
  const salt = registering ? randomBytes(16).toString('hex') : account?.salt || '00000000000000000000000000000000';
  const hash = await derive(password, salt, 64);
  if (registering) {
    if (db.accounts.some(a => a.id === id)) return reply(res, 409, { error: '该用户名已被使用' });
    account = { id, username, salt, hash: hash.toString('hex'), avatar: randomInt(101, 201) };
  } else if (!account || !timingSafeEqual(hash, Buffer.from(account.hash, 'hex'))) {
    return reply(res, 401, { error: '用户名或密码错误' });
  }
  const token = randomBytes(32).toString('hex');
  const sessions = db.sessions.filter(s => s.expires > now && s.key !== key);
  sessions.push({ key: digest(token), username: account.username, expires: now + lifetime * 1000 });
  save({ ...db, accounts: registering ? [...db.accounts, account] : db.accounts, sessions });
  res.setHeader('Set-Cookie', cookieName + '=' + token + '; Max-Age=' + lifetime + scope);
  return reply(res, registering ? 201 : 200, profile(account));
};

module.exports = auth;
module.exports.workshopAI = workshopAI;
