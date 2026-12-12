const auth = require('./auth.cjs');
const http = require('node:http');
const {randomBytes} = require('node:crypto');
const {readFileSync} = require('node:fs');
const html = readFileSync(__dirname + '/index.html');
const publicAssets = new Map([
  ['/lobby.css', 'text/css; charset=utf-8'],
  ['/assets/hero.png', 'image/png'],
  ['/assets/hero-extended.png', 'image/png'],
  ['/assets/flight-chart.png', 'image/png'],
  ['/assets/flight-robot.png', 'image/png'],
  ['/assets/brand-bot.png', 'image/png'],
  ['/assets/duel.png', 'image/png'],
  ['/assets/friends.png', 'image/png'],
  ['/assets/card-cloud.png', 'image/png'],
].map(([path, type]) => [path, {type, content: readFileSync(__dirname + path)}]));
const beta = process.env.JIJIKING_BETA === '1';
const mount = beta ? '/jijiking/beta' : '/jijiking';
const rooms = new Map();
const roomCapacity = 4;
const fee = .0005, slip = .0004, capital = 100000;
const bitcoin = {symbol:'比特币（模拟）',price:600000}, matchDurationMs=60000;
const liveTicker='https://api.exchange.coinbase.com/products/BTC-USD/ticker';
const quoteMaxAge=8000;
const useGate=process.env.JIJIKING_LIVE_SOURCE==='gate';
const quoteSymbol=useGate?'BTC/USDT':'BTC/USD';
const quoteSource=useGate?'Gate':'Coinbase';
const quoteCurrency=useGate?'USDT':'USD';
const gateAvailable=!useGate||typeof WebSocket==='function';
const gateEndpoint='wss://api.gateio.ws/ws/v4/';
let gate=null, gateEpoch=0, gateRetryAt=0, gateRetryDelay=1000;
function disconnectGate(connection, retry=true) {
  if(gate!==connection) return;
  gate=null;liveQuote=null;
  if(retry) {
    gateRetryAt=Date.now()+gateRetryDelay;
    gateRetryDelay=Math.min(30000,gateRetryDelay*2);
  } else {
    gateRetryAt=0;gateRetryDelay=1000;
  }
  try {connection.ws.close();} catch {}
}
function maintainGate(demand, now=Date.now()) {
  if(!gateAvailable) return;
  if(!demand) {
    if(gate) disconnectGate(gate,false);
    gateRetryAt=0;gateRetryDelay=1000;return;
  }
  if(gate) {
    if(now-gate.lastTradeAt>quoteMaxAge) disconnectGate(gate);
    return;
  }
  if(now<gateRetryAt) return;
  let ws;
  try {ws=new WebSocket(gateEndpoint);} catch {
    gateRetryAt=now+gateRetryDelay;
    gateRetryDelay=Math.min(30000,gateRetryDelay*2);return;
  }
  const connection=gate={ws,epoch:++gateEpoch,lastTradeAt:now,lastId:null};
  ws.addEventListener('open',()=>{
    if(gate!==connection) return;
    try {
      ws.send(JSON.stringify({time:Math.floor(Date.now()/1000),
        channel:'spot.trades',event:'subscribe',payload:['BTC_USDT']}));
    } catch {disconnectGate(connection);}
  });
  for(const event of ['close','error']) ws.addEventListener(event,()=>disconnectGate(connection));
  ws.addEventListener('message',({data})=>{
    if(gate!==connection||typeof data!=='string'||data.length>16384) return;
    let message;
    try {message=JSON.parse(data);} catch {return;}
    if(message?.channel!=='spot.trades') return;
    if(message.error||(message.event==='subscribe'&&message.result?.status!=='success')) {
      disconnectGate(connection);return;
    }
    const d=message.result;
    if(message.event!=='update'||d?.currency_pair!=='BTC_USDT') return;
    const price=Number(d.price), time=Number(d.create_time_ms), receivedAt=Date.now();
    const id=String(d.id??'');
    if(!id||id===connection.lastId||!Number.isFinite(price)||price<=0||!Number.isFinite(time)||
      time>receivedAt+3000||receivedAt-time>quoteMaxAge||(liveQuote&&time<liveQuote.time))return;
    connection.lastId=id;connection.lastTradeAt=receivedAt;
    liveQuote={price,time,receivedAt,epoch:connection.epoch};
    gateRetryDelay=1000;
  });
}
function maintainLiveQuote(demand, now=Date.now()) {
  if(useGate) maintainGate(demand,now);
  else if(demand) void refreshLiveQuote(now);
}
let liveQuote=null, quotePending=false, previousRequest=0, quoteCooldown=0;
function freshQuote(now=Date.now()) {
  return liveQuote&&now-liveQuote.receivedAt<=quoteMaxAge&&now-liveQuote.time<=quoteMaxAge?liveQuote:null;
}
async function refreshLiveQuote(now=Date.now()) {
  if(quotePending||now-previousRequest<1000||now<quoteCooldown) return;
  quotePending=true;previousRequest=now;
  try {
    const res=await fetch(liveTicker,{signal:AbortSignal.timeout(1800),redirect:'error',cache:'no-store'});
    if(!res.ok) {
      if(res.status===429) quoteCooldown=Date.now()+15000;
      return;
    }
    const data=await res.json(), price=Number(data.price), time=Date.parse(data.time), receivedAt=Date.now();
    if(Number.isFinite(price)&&price>0&&Number.isFinite(time)&&time<=receivedAt+3000&&
      receivedAt-time<=quoteMaxAge&&(!liveQuote||time>=liveQuote.time))liveQuote={price,time,receivedAt};
  } catch {} finally {quotePending=false;}
}
const presets=[
  {id:'trend',name:'顺势',description:'近 10 秒涨跌达到阈值，跟着方向走。',type:'trend',threshold:.002,leverage:2},
  {id:'reverse',name:'反转',description:'近 10 秒急涨急跌达到阈值，反向跟进。',type:'reverse',threshold:.003,leverage:3},
  {id:'hold',name:'空仓',description:'不自动下单，用空仓净值做对照。',type:'hold',threshold:0,leverage:1},
  {id:'breakout',name:'破位',description:'冲过前 6 个报价的最高点或最低点才跟进。',type:'breakout',threshold:.00015,leverage:2},
  {id:'revert',name:'回归',description:'价格偏离短均线时，博弈回到均线附近。',type:'revert',threshold:.00045,leverage:1.5},
  {id:'cross',name:'双均交锋',description:'快慢均线交叉时进场，反向交叉或差距缩小时退出。',type:'cross',threshold:.00015,leverage:2},
  {id:'streak',name:'三连追击',description:'连续 3 次报价同涨或同跌，且累计波幅达标才跟进。',type:'streak',threshold:.00025,leverage:2},
  {id:'confirm',name:'双窗同向',description:'近 3 秒和近 8 秒同向、且波幅都达标才进场。',type:'confirm',threshold:.00025,leverage:1.5},
  {id:'squeeze',name:'窄幅突围',description:'先横盘再突破才进场，不在宽幅震荡里追价。',type:'squeeze',threshold:.00015,leverage:2},
  {id:'pullback',name:'回踩接力',description:'确认大方向，等反向回踩后重新朝原方向走再进场。',type:'pullback',threshold:.0003,leverage:2}
];
const presetById=new Map(presets.map(p=>[p.id,p]));
const pickConfig=({type,threshold,leverage})=>({type,threshold,leverage});
const defaultStrategy=pickConfig(presets[0]);
const minimumSamples={hold:1,trend:2,reverse:2,streak:4,revert:6,squeeze:7,breakout:7,cross:8,confirm:9,pullback:9};
const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
function strategySignal(s,history,position=0) {
  const tail=history.slice(-11);
  const gap=tail.lastIndexOf(null);
  const h=tail.slice(gap+1);
  const p=h.at(-1), past=h.slice(0,-1);
  const threshold=s.threshold;
  const signal=(change, eligible=true)=>({change,side:eligible&&Math.abs(change)>threshold?Math.sign(change):0});
  const neutral={side:0,change:0};
  if(h.length<minimumSamples[s.type]) return null;
  if(s.type==='hold') return neutral;
  const change=p/h[0]-1;
  if(s.type==='trend')return signal(change);
  if(s.type==='reverse')return {change,side:Math.abs(change)>threshold?-Math.sign(change):0};
  if(s.type==='streak'&&h.length>=4) {
    const last=h.slice(-4);
    const side=Math.sign(p/last[0]-1);
    return signal(p/last[0]-1,last.slice(1).every((v,i)=>Math.sign(v-last[i])===side));
  }
  if(s.type==='revert'&&h.length>=6) return signal(1-p/mean(past.slice(-5)));
  if((s.type==='squeeze'||s.type==='breakout')&&h.length>=7) {
    const range=past.slice(-6), high=Math.max(...range), low=Math.min(...range);
    if(s.type==='squeeze'&&high/low-1>0.0012) return neutral;
    return signal(p>high?p/high-1:p<low?p/low-1:0);
  }
  if(s.type==='cross'&&h.length>=8) {
    const delta=mean(h.slice(-3))/mean(h.slice(-7))-1;
    const before=mean(past.slice(-3))/mean(past.slice(-7))-1;
    const side=Math.sign(delta);
    return signal(delta,Math.abs(before)<=threshold||Math.sign(before)!==side||Math.sign(position)===side);
  }
  if(s.type==='confirm'&&h.length>=9) {
    const fast=p/h.at(-4)-1, slow=p/h.at(-9)-1;
    return signal(fast,Math.sign(fast)===Math.sign(slow)&&Math.abs(slow)>threshold);
  }
  if(s.type==='pullback'&&h.length>=9) {
    const earlier=h.at(-3)/h.at(-9)-1;
    const pullback=h.at(-2)/h.at(-3)-1;
    const rebound=p/h.at(-2)-1;
    const side=Math.sign(earlier);
    return signal(earlier,
      (Math.sign(pullback)===-side&&Math.sign(rebound)===side&&Math.abs(pullback)>=threshold/3)||
      (Math.sign(position)===side&&Math.sign(rebound)===side));
  }
  return neutral;
}
const studioExplanations={
  trend:'比较最近一段连续报价的首尾价格（最多 11 笔）。涨幅超过 0.2% 顺势做多，跌幅超过 0.2% 顺势做空；不达阈值时给出空仓信号。',
  reverse:'比较最近一段连续报价的首尾价格（最多 11 笔）。涨幅超过 0.3% 给出做空信号，跌幅超过 0.3% 给出做多信号；波动不够时不反向下注。',
  hold:'始终给出空仓信号，不自动开仓。适合当对照，比较别的策略在模拟手续费和滑点下的表现。',
  breakout:'取当前价之前 6 笔报价的最高和最低价。当前价超过区间上沿或跌破下沿，且相对边界的差幅超过 0.015%，才沿突破方向给信号。',
  revert:'比较当前价与前 5 笔报价的均价。按「1 − 当前价 ÷ 均价」计算偏离，绝对值超过 0.045% 时，低于均价做多，高于均价做空。',
  cross:'比较 3 笔快均线和 7 笔慢均线。两者差幅超过 0.015%，且上一笔差距还小、方向刚翻转，或已经持有同方向仓位，才给出相应方向。',
  streak:'看最近 4 笔报价形成的连续 3 次变动。必须每次都上涨或每次都下跌，且累计涨跌幅超过 0.025%，才跟随方向。',
  confirm:'同时算最近 3 个报价间隔和 8 个报价间隔的涨跌幅。两段必须同向，且两段各自的绝对涨跌幅都超过 0.025%，才跟进。',
  squeeze:'先看当前价之前 6 笔报价。高低点价差相对低点不超过 0.12%，才继续检查突破；相对区间边界的差幅超过 0.015% 时跟进。',
  pullback:'先确认前段走势超过 0.03%，再等至少 0.01% 的反向回踩和一次同向恢复。已有同向仓位时，只要前段仍达阈值、最新一笔又沿原方向走，也可延续信号。'
};
const studioSignalSource=[
  'const minimumSamples = '+JSON.stringify(minimumSamples,null,2)+';',
  'const mean = '+mean.toString()+';',
  strategySignal.toString()
].join('\n\n');
const makePlayer = (identity={}) => ({
  ...identity,
  token: randomBytes(24).toString('hex'), cash: capital, qty:0, entry:0,
  fees:0, used:0, paused:false, busted:false, strategy:{...defaultStrategy}, presetId:'trend', signal:null
});
function value(p, price) {
  const exit = price * (1 - Math.sign(p.qty) * slip);
  return p.cash + p.qty*(exit-p.entry) - Math.abs(p.qty)*exit*fee;
}
function fill(room,p,direction,amount,closing,forced=false) {
  const quantity=Math.min(amount,forced ? Infinity : Math.max(0,room.liquidity-p.used));
  if (quantity<1e-8) return;
  const price=room.price*(1+direction*slip), cost=quantity*price*fee;
  if (closing) {
    p.cash-=quantity*direction*(price-p.entry);
    p.qty=quantity===Math.abs(p.qty)?0:p.qty+direction*quantity;
  } else {
    p.entry=(p.entry*Math.abs(p.qty)+quantity*price)/(Math.abs(p.qty)+quantity);
    p.qty+=direction*quantity;
  }
  p.cash-=cost;
  p.fees+=cost;
  p.used+=quantity;
  const trade={
    player:room.players.indexOf(p)+1, tick:room.history.length-1,
    second:Math.min(matchDurationMs/1000,Math.max(0,Math.floor((Date.now()-room.startedAt)/1000))),
    side:direction>0?'buy':'sell', closing, forced, price, quantity, position:p.qty,
    leverage:p.strategy.leverage
  };
  const key=[trade.tick,trade.player,trade.side,closing,forced,trade.leverage].join(':');
  const existing=room.trades.get(key);
  if(existing) {
    existing.quantity+=quantity;
    existing.position=p.qty;
  } else {
    room.trades.set(key,{...trade,id:++room.tradeSequence});
  }
}
const close=(r,p,part=1,forced=false)=>fill(r,p,-Math.sign(p.qty),Math.abs(p.qty)*part,true,forced);
function validate(s) {
  return s&&!Array.isArray(s)&&['trend','reverse','hold'].includes(s.type)&&
    Number.isFinite(s.threshold)&&s.threshold>=0&&s.threshold<=1&&
    Number.isFinite(s.leverage)&&s.leverage>=1&&s.leverage<=5;
}
async function roomIdentity(req,rawName,seat) {
  // Use the same cookie validation as /api/auth/me, not a browser-supplied account name.
  const profile=await auth({method:'GET',headers:req.headers},null,'/api/auth/me',null,(_res,_code,data)=>data);
  if(profile.username) return {name:profile.username,guest:false};
  const clean=typeof rawName==='string' ? rawName.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu,'').trim() : '';
  let name=Array.from(clean).slice(0,16).join('');
  if(!name||name==='急急机器人') name='游客'+seat;
  return {name,guest:true};
}
function makePracticeBot() {
  return {...makePlayer({name:'急急机器人',guest:false}),bot:true};
}
function tick(room) {
  if (room.phase!=='live') return;
  const now=Date.now();
  const quote=room.mode==='live'?freshQuote(now):null;
  if(now>=room.until) {
    if(quote) {room.price=quote.price;room.quoteAt=quote.time;room.quoteEpoch=quote.epoch;}
    if(room.mode==='live') room.quoteStatus=quote?'fresh':'last';
    for(const p of room.players) close(room,p,1,true);
    room.phase='done';
    return;
  }
  if(room.mode==='live') {
    room.quoteStatus=quote?'fresh':'stale';
    if(!quote) {
      room.history.push(null);
      for(const p of room.players) p.signal=null;
      return;
    }
    room.price=quote.price;room.quoteAt=quote.time;room.quoteEpoch=quote.epoch;
  } else {
    room.price*=Math.exp(Math.sin(room.history.length/17)*.0015+(Math.random()-.5)*.006);
  }
  room.history.push(room.price);
  room.liquidity=(15000+Math.random()*50000)/room.price;
  for(const p of room.players) {
    p.used=0;
    const equity=value(p,room.price);
    if(p.qty && equity<=Math.abs(p.qty)*room.price*.08) {close(room,p,1,true);p.busted=true;}
    if(p.busted||p.paused||room.history.length%5) continue;
    const s=p.strategy;
    p.signal=strategySignal(s,room.history,p.qty);
    if(!p.signal)continue;
    const {side}=p.signal;
    if(p.qty&&Math.sign(p.qty)!==side) {close(room,p);continue;}
    if(side) {
      const target=Math.max(0,equity)*s.leverage/(room.price*(1+slip+fee));
      fill(room,p,side,Math.max(0,target-Math.abs(p.qty)),false);
    }
  }
}
setInterval(()=>{
  maintainLiveQuote([...rooms.values()].some(r=>r.mode==='live'&&r.phase!=='done'));
  for(const [code,r] of rooms) {
    if(Date.now()-r.created>3600000) rooms.delete(code);
    else tick(r);
  }
},1000).unref();
function reply(res,status,data) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
}
async function body(req) {
  let size=0;
  const chunks=[];
  for await(const chunk of req) {
    size+=chunk.length;
    if(size>4096) return null;
    chunks.push(chunk);
  }
  try{return JSON.parse(Buffer.concat(chunks));}catch{return null;}
}
http.createServer(async(req,res)=>{
  const query=req.url.indexOf('?');
  const pathname=query===-1?req.url:req.url.slice(0,query);
  if(beta && pathname!==mount && !pathname.startsWith(mount+'/'))
    return reply(res,404,{error:'页面不存在'});
  const path=pathname===mount||pathname.startsWith(mount+'/')?pathname.slice(mount.length):pathname;
  if(beta) res.setHeader('X-Robots-Tag','noindex');
  if (req.method === 'GET' && /^\/assets\/avatars\/bot-(1(?:0[1-9]|[1-9][0-9])|200)\.png$/.test(path)) {
    try {
      const image = await require('node:fs/promises').readFile(__dirname + path);
      res.writeHead(200, {'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400'});
      return res.end(image);
    } catch {
      return reply(res, 404, {error: '头像不存在'});
    }
  }
  if (req.method === 'GET' && publicAssets.has(path)) {
    const {type, content} = publicAssets.get(path);
    res.writeHead(200, {'Content-Type': type});
    return res.end(content);
  }
  if(req.method==='GET' && ['', '/', '/index.html'].includes(path)) {
    if(pathname===mount) {res.writeHead(308,{Location:mount+'/'+(query===-1?'':req.url.slice(query))});return res.end();}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(html);
  }
  if(beta&&req.method==='GET'&&path==='/api/strategies') return reply(res,200,{
    presets:presets.map(p=>({...p,explanation:studioExplanations[p.id]})),
    signalSource:studioSignalSource
  });
  if (beta && path==='/api/workshop/ai') {
    try { return await auth.workshopAI(req,res,body,reply); }
    catch { return reply(res,500,{error:'策略服务暂时无法处理请求'}); }
  }
  if (path.startsWith('/api/auth/')) {
    try { return await auth(req, res, path, body, reply); }
    catch (error) { console.error(error); return reply(res,500,{error:'账号服务暂时无法处理请求'}); }
  }
  if(req.method!=='POST'||path!=='/api/room') return reply(res,404,{error:'页面不存在'});
  try {
    const data=await body(req);
    if(!data||typeof data!=='object') return reply(res,400,{error:'请求格式有误'});
    if(data.action==='create') {
      if(rooms.size>=200) return reply(res,503,{error:'房间已满，请稍后再试'});
      let code;
      do{code=randomBytes(4).toString('hex').toUpperCase();}while(rooms.has(code));
      const p=makePlayer(await roomIdentity(req,data.nickname,1));
      rooms.set(code,{created:Date.now(),round:1,phase:'waiting',mode:'simulated',players:[p]});
      return reply(res,200,{code,token:p.token});
    }
    const r=rooms.get(String(data.code||'').toUpperCase());
    if(!r) return reply(res,404,{error:'房间不存在或已过期'});
    if(data.action==='join') {
      const identity=await roomIdentity(req,data.nickname,r.players.length+1);
      if(r.players.length>=roomCapacity) return reply(res,409,{error:'房间已满（最多 4 人）'});
      if(r.phase!=='waiting') return reply(res,409,{error:'对局已经开始'});
      const p=makePlayer(identity);
      r.players.push(p);
      return reply(res,200,{code:String(data.code).toUpperCase(),token:p.token});
    }
    const p=r.players.find(x=>!x.bot&&x.token===data.token);
    if(!p) return reply(res,403,{error:'房间凭证无效'});
    const now=Date.now();
    if(data.action==='quoteMode') {
      if(p!==r.players[0]) return reply(res,403,{error:'只有房主可以选择行情'});
      if(r.phase!=='waiting') return reply(res,409,{error:'开局后不可切换行情'});
      if(!['live','simulated'].includes(data.mode)) return reply(res,400,{error:'不支持该类行情'});
      if(data.mode==='live'&&(beta||!gateAvailable)) return reply(res,409,{error:'实时行情暂不可用，可使用合成行情'});
      r.mode=data.mode;
      if(r.mode==='live')maintainLiveQuote(true,now);
    } else if(data.action==='addBot'||data.action==='removeBot') {
      if(p!==r.players[0]) return reply(res,403,{error:'只有房主可以添加或移除机器人'});
      if(r.phase!=='waiting') return reply(res,409,{error:'只能在开局前调整机器人'});
      const botIndex=r.players.findIndex(player=>player.bot);
      if(data.action==='addBot') {
        if(botIndex!==-1) return reply(res,409,{error:'房间已有机器人'});
        if(r.players.length>=roomCapacity) return reply(res,409,{error:'房间已满（最多 4 人）'});
        r.players.push(makePracticeBot());
      } else {
        if(botIndex===-1) return reply(res,409,{error:'房间没有机器人'});
        r.players.splice(botIndex,1);
      }
    } else if(data.action==='rematch') {
      if(p!==r.players[0]) return reply(res,403,{error:'只有房主可以准备下一局'});
      if(r.phase!=='done') return reply(res,409,{error:'本局结算后才能准备下一局'});
      for(const player of r.players) Object.assign(player,{cash:capital,qty:0,entry:0,fees:0,used:0,paused:false,busted:false,signal:null});
      for(const key of ['price','history','symbol','startedAt','until','trades','tradeSequence','liquidity','quoteStatus','quoteAt','quoteEpoch']) delete r[key];
      r.phase='waiting';r.round++;r.created=now;
    } else if(data.action==='start') {
      if(p!==r.players[0]) return reply(res,403,{error:'只有房主可以开始对局'});
      if(r.phase!=='waiting'||r.players.length<2) return reply(res,409,{error:'至少需要 2 名参赛者，且房间尚未开局'});
      const quote=r.mode==='live'?freshQuote(now):null;
      if(r.mode==='live'&&!quote) return reply(res,409,{error:'还没收到实时报价，可稍等或切回合成行情'});
      r.symbol=quote?quoteSymbol:bitcoin.symbol;r.price=quote?quote.price:bitcoin.price;
      r.quoteStatus=quote?'fresh':'simulated';r.quoteAt=quote?.time??null;r.quoteEpoch=quote?.epoch;
      r.history=[r.price];r.liquidity=0;r.startedAt=now;r.until=now+matchDurationMs;r.phase='live';
      r.trades=new Map();r.tradeSequence=0;
    } else if(data.action==='loadout') {
      if(r.phase!=='waiting') return reply(res,409,{error:'对局已开打，本局策略已锁定'});
      if(data.presetId!==undefined) {
        const preset=presetById.get(data.presetId);
        if(!preset||data.strategy!==undefined) return reply(res,400,{error:'请选择一个有效的内置策略'});
        p.strategy=pickConfig(preset);p.presetId=preset.id;
      } else {
        if(!validate(data.strategy)) return reply(res,400,{error:'每局只能配置一个有效策略'});
        p.strategy=pickConfig(data.strategy);p.presetId=null;
      }
    } else if(data.action==='control' && r.phase==='live' && now<r.until && !p.busted) {
      if(r.mode==='live'&&['half','flat'].includes(data.control)) {
        const quote=freshQuote(now);
        if(!quote||quote.epoch!==r.quoteEpoch||now-r.quoteAt>quoteMaxAge||r.quoteStatus!=='fresh')
          return reply(res,409,{error:'实时行情暂不可用，恢复后再平仓'});
      }
      if(data.control==='pause') p.paused=!p.paused;
      else if(['half','flat'].includes(data.control)) {
        close(r,p,data.control==='half'?.5:1);
        if(!p.qty&&data.control==='flat')p.paused=true;
      } else return reply(res,400,{error:'当前操作无效'});
    } else if(data.action!=='state') return reply(res,409,{error:'当前阶段无法执行此操作'});
    const standings=r.players.map((player,index)=>({
      number:index+1, own:player===p, name:player.name, guest:player.guest, host:index===0, ready:!!player.strategy, ...(player.bot ? {bot:true} : {}), value:value(player,r.price||0),
      strategyName:presetById.get(player.presetId)?.name??'自定义', leverage:player.strategy.leverage,
    })).sort((a,b)=>Math.round(b.value*100)-Math.round(a.value*100)||a.number-b.number);
    for(const player of standings) {
      player.rank=1+standings.filter(other=>Math.round(other.value*100)>Math.round(player.value*100)).length;
    }
    const quote=freshQuote(now);
    const quoteReady=r.mode==='simulated'||!!quote;
    const quoteStatus=r.mode==='simulated'?'simulated':r.phase==='waiting'?(quote?'fresh':'connecting'):
      r.phase==='live'&&(!quote||quote.epoch!==r.quoteEpoch||now-r.quoteAt>quoteMaxAge)?'stale':r.quoteStatus;
    return reply(res,200,{
      mode:r.mode,quoteReady,quoteStatus,quoteSource,quoteSymbol,quoteCurrency,liveAvailable:!beta&&gateAvailable,
      quoteAt:r.phase==='waiting'&&r.mode==='live'?quote?.time??null:r.quoteAt,
      round:r.round,phase:r.phase,seconds:Math.max(0,Math.ceil(((r.until||now)-now)/1000)),symbol:r.symbol||(r.mode==='live'?quoteSymbol:bitcoin.symbol),
      price:r.price,history:r.history?.slice(-120),trades:r.trades?[...r.trades.values()]:[],value:value(p,r.price||0),qty:p.qty,
      fees:p.fees,paused:p.paused,busted:p.busted,loaded:!!p.strategy,
      strategy:p.strategy,presetId:p.presetId,strategyName:presetById.get(p.presetId)?.name??'自定义',
      ...(r.phase==='waiting'?{presets}:{}),signal:p.signal,
      standings, playerCount:r.players.length, capacity:roomCapacity, isHost:r.players[0]===p
    });
  }catch{return reply(res,500,{error:'服务器暂时无法处理请求'});}
}).listen(Number(process.env.PORT||3737),process.env.BIND_ADDRESS||'127.0.0.1');
