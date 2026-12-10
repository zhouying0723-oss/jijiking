const { randomBytes, randomInt, createHash, scrypt, timingSafeEqual } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync, renameSync } = require('node:fs');
const { join } = require('node:path');
const { promisify } = require('node:util');

const derive = promisify(scrypt);
const directory = process.env.JIJIKING_AUTH_DIR || process.env.STATE_DIRECTORY || join(__dirname, '.accounts');
const file = join(directory, 'accounts.json');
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

module.exports = async function auth(req, res, path, body, reply) {
  const now = Date.now();
  const raw = (req.headers.cookie || '').match(/(?:^|;\s*)jijiking_account=([a-f0-9]{64})(?:;|$)/)?.[1];
  const key = raw && digest(raw);
  const session = db.sessions.find(s => s.key === key && s.expires > now);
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
  const scope = '; Path=/; HttpOnly; SameSite=Strict; Secure';
  if (path.endsWith('/logout')) {
    if (session) save({ ...db, sessions: db.sessions.filter(s => s.key !== key) });
    res.setHeader('Set-Cookie', 'jijiking_account=; Max-Age=0' + scope);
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
  save({ accounts: registering ? [...db.accounts, account] : db.accounts, sessions });
  res.setHeader('Set-Cookie', 'jijiking_account=' + token + '; Max-Age=' + lifetime + scope);
  return reply(res, registering ? 201 : 200, profile(account));
};
