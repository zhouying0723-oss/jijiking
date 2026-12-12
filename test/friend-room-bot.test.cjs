const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const { test } = require('node:test');
const { resolve } = require('node:path');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function availablePort() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((done, reject) => socket.close(err => err ? reject(err) : done()));
  return port;
}

test('friend-room host can manage a bot and play a complete one-player match', async t => {
  const port = await availablePort();
  const authDir=fs.mkdtempSync(path.join(os.tmpdir(),'jijiking-auth-test-'));
  const child = spawn(process.execPath, ['-e', `
    let offset=0, tick, matchFeed=false, quotePrice=125000, tickerRequests=0;
    const now=Date.now.bind(Date);
    Date.now=()=>now()+offset;
    Math.random=()=>.9;
    global.fetch=async (url)=>{
      if(url!=='https://api.exchange.coinbase.com/products/BTC-USD/ticker') throw new Error('unverified upstream');
      tickerRequests++;
      if(!matchFeed) throw new Error('offline fixture');
      return {ok:true,json:async()=>({price:String(quotePrice),time:new Date(Date.now()).toISOString()})};
    };
    const interval=global.setInterval;
    global.setInterval=(fn, delay, ...args)=>{
      if(delay===1000) tick=fn;
      return interval(fn, delay, ...args);
    };
    require(process.argv[1]);
    process.on('message', async ({ advance, ticks, feed, price })=>{
      if(feed!==undefined)matchFeed=feed;
      if(price!==undefined)quotePrice=price;
      for(let i=0;i<ticks;i++){offset+=advance;tick();await new Promise(done=>setImmediate(done));}
      process.send({advanced:true,tickerRequests});
    });
  `, resolve(__dirname, '../server.cjs')], {
    env:{...process.env,PORT:String(port),BIND_ADDRESS:'127.0.0.1',JIJIKING_AUTH_DIR:authDir},
    stdio:['ignore','ignore','inherit','ipc']
  });
  t.after(() => {child.kill();fs.rmSync(authDir,{recursive:true,force:true});});
  const base = 'http://127.0.0.1:'+port+'/jijiking/';
  let page;
  for(let attempt=0;attempt<50;attempt++){
    try { page = await fetch(base); break; }
    catch { await new Promise(done=>setTimeout(done,50)); }
  }
  assert.equal(page?.status,200);
  const html=await page.text();
  assert.match(html, /id="botToggle"[^>]*hidden/);
  assert.doesNotMatch(html, /id="solo"/);
  assert.equal((await fetch(base+'api/strategies')).status,404);
  assert.equal((await fetch(base+'lobby.css')).status,200);

  async function request(action,fields={},status=200,cookie='') {
    const response = await fetch(base+'api/room',{
      method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie},
      body:JSON.stringify({action,...fields})
    });
    assert.equal(response.status,status);
    return response.json();
  }
  async function advance(ms,ticks,extra={}) {
    const message=once(child,'message');
    child.send({advance:ms,ticks,...extra});
    const [result]=await message;assert.ok(result.advanced);return result;
  }

  // Exercise the real inline UI code against the test server without a browser.
  const elements=new Map(), storage=new Map();
  const element=id=>{
    if(!elements.has(id)) elements.set(id,{
      value:'', style:{}, dataset:{}, listeners:{}, width:780,height:270, classList:{toggle(){}}, addEventListener(type,handler){this.listeners[type]=handler;},
      setAttribute(){}, removeAttribute(){}, focus(){this.focused=true;}, replaceChildren(...items){this.children=items;},
      append(...items){this.children=items;},
      getContext(){return {clearRect(){},beginPath(){},moveTo(){},lineTo(){},closePath(){},fill(){},fillText(){},stroke(){}};}
      ,getBoundingClientRect(){return {left:0,top:0,width:390,height:135};}
    });
    return elements.get(id);
  };
  element('code').value='hold 0 1\nhold 0 1\nhold 0 1';
  let clipboardText;
  const context=vm.createContext({
    document:{getElementById:element,createElement:()=>({style:{},append(...items){this.children=items;}})}, location:{href:base}, URL,
    navigator:{clipboard:{writeText:async value=>{clipboardText=value;}}},
    Option:class {constructor(label,value){this.text=label;this.value=value;}}, setInterval(){return 1;}, clearInterval(){},
    sessionStorage:{getItem:key=>storage.get(key),setItem:(key,v)=>storage.set(key,v),removeItem:key=>storage.delete(key)},
    fetch:(path,options)=>fetch(new URL(path,base),options)
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],context);
  await element('join').onclick();
  assert.equal(element('guestNickname').focused,true);
  element('guestNickname').value='布谷';
  await element('duel').onclick();
  const host=JSON.parse(storage.get('jijiking-room'));
  let state=await request('state',host);
  const render=state=>vm.runInContext('render('+JSON.stringify(state)+')',context);
  render(state);
  assert.equal(state.phase,'waiting');
  assert.equal(state.playerCount,1);
  assert.equal(state.standings[0].name,'布谷');
  assert.equal(state.symbol,'比特币（模拟）');
  assert.equal(element('botToggle').hidden,false);
  assert.equal(element('botToggle').textContent,'添加机器人');
  assert.equal(element('startRoom').disabled,true);
  await request('start',host,409);

  await element('botToggle').onclick();
  state=await request('state',host);
  assert.equal(state.playerCount,2);
  assert.ok(state.standings.every(p=>p.value===100000));
  assert.equal(element('startRoom').disabled,false);
  assert.equal(element('botToggle').textContent,'移除机器人');
  assert.equal(element('invite').hidden,false);
  await element('invite').onclick();
  assert.match(clipboardText,/来《急急短线王》打个 1 分钟快局/);
  assert.match(clipboardText,new RegExp('房间码：'+host.code));
  assert.ok(clipboardText.includes(base+'?room='+host.code));
  await request('addBot',host,409);
  await element('botToggle').onclick();
  assert.equal((await request('state',host)).playerCount,1);
  assert.equal(element('startRoom').disabled,true);

  const shared=await request('create');
  const guest=await request('join',{code:shared.code,nickname:'  小云朵  '});
  const registered=await fetch(base+'api/auth/register',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({username:'Friend_A',password:'A-local-test-password'})
  });
  assert.equal(registered.status,201);
  const cookie=registered.headers.get('set-cookie').split(';')[0];
  const signedIn=await request('join',{code:shared.code,nickname:'Not_Account',username:'Fake'},200,cookie);
  const names=(await request('state',shared)).standings.map(p=>[p.name,p.guest]);
  assert.ok(names.some(([name,guest])=>name==='小云朵'&&guest));
  assert.ok(names.some(([name,guest])=>name==='Friend_A'&&!guest));
  assert.ok(names.every(([name])=>name!=='Not_Account'&&name!=='Fake'));
  assert.equal((await request('state',signedIn)).standings.find(p=>p.own).name,'Friend_A');
  await request('addBot',guest,403);
  await request('addBot',shared);
  await request('removeBot',guest,403);
  render(await request('state',guest));
  assert.equal(element('botToggle').hidden,true);
  assert.equal((await request('state',guest)).standings.filter(p=>p.bot).length,1);
  await request('join',{code:shared.code},409);
  await request('removeBot',shared);
  await request('join',{code:shared.code});
  await request('addBot',shared,409);
  assert.equal((await request('start',shared)).playerCount,4);

  render(await request('state',host));
  await element('botToggle').onclick();
  assert.equal(element('loadout').hidden,false);
  assert.equal(element('clock').hidden,true);
  assert.equal(element('battlePanel').hidden,true);
  assert.equal(element('rank').children.length,2);
  await request('loadout',{...host,strategy:[]},400);
  const catalog=state.presets;
  assert.equal(catalog.length,10);
  assert.equal(new Set(catalog.map(p=>p.name)).size,10);
  assert.ok(catalog.every(p=>[2,4].includes([...p.name].length)));
  assert.equal(state.presetId,'trend');
  assert.equal(element('mainPick').children.length,11);
  assert.equal(element('mainPick').children[0].text,'顺势');
  assert.match(element('presetSummary').textContent,/跟着方向走/);
  for(const p of catalog) {
    element('mainPick').value=p.id;
    await element('mainPick').onchange();
    const applied=await request('state',host);
    assert.equal(applied.presetId,p.id);
    assert.equal(applied.strategyName,p.name);
    assert.equal(applied.strategy.type,p.type);
  }
  await request('loadout',{...host,presetId:'unknown'},400);
  await request('loadout',{...host,presetId:'trend',strategy:{type:'hold',threshold:0,leverage:1}},400);
  element('mainPick').value='custom';
  element('customPick').value='1';
  await element('mainPick').onchange();
  assert.equal((await request('state',host)).loaded,true);
  assert.equal(element('loadoutState').textContent,'已启用');
  const waitingState=await request('state',host);
  await element('startRoom').onclick();
  state=await request('state',host);
  assert.equal(state.phase,'live');
  assert.equal(state.symbol,'比特币（模拟）');
  assert.equal(state.price,600000);
  assert.ok(state.seconds>=58 && state.seconds<=60);
  assert.equal(element('clock').hidden,false);
  assert.equal(element('battlePanel').hidden,false);
  assert.equal(element('loadout').hidden,true);
  assert.equal(element('botToggle').hidden,true);
  assert.match(element('strategyDetail').textContent,/空仓策略/);
  render(waitingState);
  assert.equal(element('arenaScreen').dataset.phase,'live');
  await request('loadout',{...host,strategy:[]},409);
  await request('loadout',{...host,presetId:'trend'},409);
  await request('removeBot',host,409);

  // Reproduce the exact strategies from the reported 1-minute match.
  const trio=await request('create',{nickname:'策略二'});
  const trend=await request('join',{code:trio.code,nickname:'策略一'});
  const unsaved=await request('join',{code:trio.code,nickname:'未启用'});
  await request('addBot',trio);
  const s1={type:'trend',threshold:.002,leverage:2};
  const s2={type:'reverse',threshold:.003,leverage:3};
  await request('loadout',{...trio,strategy:[s2,s1]},400);
  await request('loadout',{...trio,strategy:s2});
  await request('loadout',{...trend,strategy:s1});
  await request('start',trio);
  await advance(1000,19);
  const reverseState=await request('state',trio);
  const trendState=await request('state',trend);
  const idleState=await request('state',unsaved);
  assert.ok(reverseState.qty<0 && reverseState.fees>0);
  assert.equal(reverseState.signal.side,-1);
  assert.ok(trendState.qty>0 && trendState.fees>0);
  assert.equal(trendState.signal.side,1);
  assert.equal(trendState.value,trendState.standings.find(p=>p.bot).value);
  assert.equal(idleState.loaded,true);
  assert.deepEqual(idleState.strategy,s1);
  assert.ok(idleState.qty>0);
  assert.equal(idleState.value,trendState.value);
  assert.equal(idleState.signal.side,1);
  assert.deepEqual(trendState.trades,reverseState.trades);
  const openSell=trendState.trades.find(p=>p.player===1&&p.side==='sell');
  const openBuy=trendState.trades.find(p=>p.player===2&&p.side==='buy');
  assert.equal(openSell.leverage,3);
  assert.ok(openSell.position<0&&openSell.quantity>0&&openSell.price>0);
  assert.ok(openBuy.position>0&&openBuy.leverage===2);
  assert.equal(new Set(trendState.trades.map(p=>p.player)).size,4);
  render(trendState);
  assert.equal(element('tradeLegend').children.length,4);
  const marker=vm.runInContext('chartTargets.find(x=>x.trade.player===1)',context);
  element('chart').listeners.click({clientX:marker.x/2,clientY:marker.y/2});
  assert.match(element('tradeDetail').textContent,/策略二.*卖出开仓.*\n成交后持仓：空仓.*杠杆 ×3/);
  state=await request('state',host);
  assert.equal(state.phase,'live');
  assert.equal(state.value,100000);
  assert.ok(state.seconds>=38 && state.seconds<=41);
  assert.notEqual(state.standings.find(p=>p.bot).value,100000);
  assert.equal((await request('control',{...host,control:'pause'})).paused,true);
  await request('control',{...host,control:'switch',slot:2},400);
  assert.equal((await request('control',{...host,control:'pause'})).paused,false);
  await advance(39000,1);
  assert.equal((await request('state',host)).phase,'live');
  await advance(3000,1);
  state=await request('state',host);
  assert.equal(state.phase,'done');
  assert.equal(state.seconds,0);
  assert.equal(state.standings[0].rank,1);
  assert.equal(state.standings[0].bot,true);
  assert.equal(state.standings.find(p=>p.own).rank,2);
  vm.runInContext('render('+JSON.stringify(state)+')',context);
  assert.match(element('status').textContent,/第 2 名/);
  assert.ok(element('rank').children.some(row=>row.children[1].children[0].textContent==='急急机器人'));
  assert.equal(element('duel').disabled,false);
  await request('control',{...host,control:'pause'},409);
  assert.equal((await request('state',shared)).phase,'done');
  const finished=await request('state',trio);
  assert.equal(finished.phase,'done');
  assert.ok(finished.trades.some(t=>t.player===1&&t.side==='buy'&&t.closing&&t.forced&&t.position===0));
  assert.ok(finished.trades.some(t=>t.player===2&&t.side==='sell'&&t.closing&&t.forced&&t.position===0));

  assert.equal(element('rematch').hidden,false);
  const previous=(await request('state',host));
  const reopened=await request('rematch',host);
  assert.equal(reopened.round,previous.round+1);
  assert.equal(reopened.phase,'waiting');
  assert.equal(reopened.presetId,previous.presetId);
  assert.equal(reopened.standings.find(p=>p.bot).strategyName,'顺势');
  assert.equal(reopened.playerCount,2);
  assert.deepEqual(reopened.trades,[]);
  assert.ok(reopened.standings.every(p=>p.value===100000));
  vm.runInContext('render('+JSON.stringify(reopened)+')',context);
  vm.runInContext('render('+JSON.stringify(previous)+')',context);
  assert.equal(element('arenaScreen').dataset.phase,'waiting');
  assert.equal((await request('start',host)).phase,'live');

  // One public venue feed for all live rooms; no quote means no fictitious fills.
  const live=await request('create',{nickname:'实时房主'});
  const secondLive=await request('create',{nickname:'另一间实时房'});
  const liveGuest=await request('join',{code:live.code,nickname:'实时好友'});
  await request('quoteMode',{...liveGuest,mode:'live'},403);
  await request('addBot',live);
  await request('quoteMode',{...live,mode:'live'});
  await request('quoteMode',{...secondLive,mode:'live'});
  await request('start',live,409);
  const before=(await advance(0,0)).tickerRequests;
  const after=(await advance(1000,1,{feed:true})).tickerRequests;
  assert.equal(after-before,1);
  assert.equal((await request('state',live)).quoteReady,true);
  const opened=await request('start',live);
  assert.equal(opened.price,125000);
  assert.equal(opened.symbol,'BTC/USD');
  assert.equal(opened.quoteStatus,'fresh');
  await request('quoteMode',{...live,mode:'simulated'},409);
  await advance(1000,2,{price:126000});
  assert.equal((await request('state',liveGuest)).price,126000);
  await advance(1000,12,{feed:false});
  const disconnected=await request('state',live);
  assert.equal(disconnected.quoteStatus,'stale');
  assert.equal(disconnected.price,126000);
  assert.equal(disconnected.history.at(-1),null);
  await request('control',{...live,control:'flat'},409);
  await advance(1000,2,{feed:true,price:127000});
  const recovered=await request('state',liveGuest);
  assert.equal(recovered.quoteStatus,'fresh');
  assert.equal(recovered.price,127000);
  await advance(100000,1,{feed:false});
  assert.equal((await request('state',live)).quoteStatus,'last');
});

test('Gate opt-in shares one socket, rejects invalid trades and resumes only on fresh quotes', async t=>{
  const port=await availablePort();
  const child=spawn(process.execPath,['-e',`
    let tick,offset=0,count=0,latest;
    const now=Date.now.bind(Date);
    Date.now=()=>now()+offset;
    const interval=global.setInterval;
    global.setInterval=(fn,delay,...args)=>{
      if(delay===1000)tick=fn;
      return interval(fn,delay,...args);
    };
    global.fetch=()=>{throw new Error('unexpected HTTP ticker')};
    global.WebSocket=class extends EventTarget {
      constructor(url) {
        super(); if(url!=='wss://api.gateio.ws/ws/v4/')throw new Error('wrong endpoint');
        count++;latest=this;
        setImmediate(()=>this.dispatchEvent(new Event('open')));
      }
      send(raw) {this.subscription=JSON.parse(raw);}
      close() {}
    };
    require(process.argv[1]);
    process.on('message',async ({ms=0,drop=false,price,age=0,pair='BTC_USDT',id=1})=>{
      if(drop)latest.dispatchEvent(new Event('close'));
      offset+=ms;
      if(price!==undefined)latest.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({
        channel:'spot.trades',event:'update',result:{id,price,currency_pair:pair,create_time_ms:String(Date.now()-age)}
      })}));
      tick();await new Promise(done=>setImmediate(done));process.send({count,subscription:latest?.subscription});
    });
  `,resolve(__dirname,'../server.cjs')],{
    env:{...process.env,PORT:String(port),BIND_ADDRESS:'127.0.0.1',JIJIKING_LIVE_SOURCE:'gate'},
    stdio:['ignore','ignore','inherit','ipc']
  });
  t.after(()=>child.kill());
  const base='http://127.0.0.1:'+port+'/jijiking/';
  let page;
  for(let i=0;i<50&&!page;i++){
    try{page=await fetch(base);}catch{await new Promise(done=>setTimeout(done,50));}
  }
  assert.equal(page?.status,200);
  assert.match(await page.text(),/id="liveQuoteOption"/);
  async function request(action,fields={},status=200){
    const response=await fetch(base+'api/room',{method:'POST',body:JSON.stringify({action,...fields})});
    assert.equal(response.status,status);return response.json();
  }
  async function step(fields={}){
    const promise=once(child,'message');child.send(fields);return (await promise)[0];
  }
  const host=await request('create');
  const second=await request('create');
  await request('addBot',host);
  await request('quoteMode',{...host,mode:'live'});
  await request('quoteMode',{...second,mode:'live'});
  const subscribed=await step();
  assert.equal(subscribed.count,1);
  assert.equal(subscribed.subscription.channel,'spot.trades');
  assert.deepEqual(subscribed.subscription.payload,['BTC_USDT']);
  await step({price:'11111',pair:'ETH_USDT'});
  await step({price:'11000',age:12000});
  await request('start',host,409);
  await step({price:'120000'});
  assert.equal((await request('state',second)).quoteReady,true);
  const started=await request('start',host);
  assert.equal(started.symbol,'BTC/USDT');
  assert.equal(started.quoteSource,'Gate');
  assert.equal(started.quoteCurrency,'USDT');
  assert.equal(started.price,120000);
  await step({ms:1000,price:'200000',id:1}); // Duplicate is ignored.
  assert.equal((await request('state',host)).price,120000);
  await step({ms:1000,price:'123000',id:2});
  assert.equal((await request('state',host)).price,123000);
  assert.equal((await step({drop:true})).count,1);
  const stale=await request('state',host);
  assert.equal(stale.quoteStatus,'stale');
  assert.equal(stale.history.at(-1),null);
  await request('control',{...host,control:'flat'},409);
  assert.equal((await step({ms:1000})).count,2);
  await step({ms:1000,price:'125000',id:3});
  assert.equal((await request('state',host)).price,125000);
  await step({ms:65000});
  assert.equal((await request('state',host)).quoteStatus,'last');
});

test('each named preset uses its own trading signal logic', ()=>{
  // Load the pure catalog and evaluator from the deployed single-file server.
  const source=fs.readFileSync(resolve(__dirname,'../server.cjs'),'utf8');
  const evaluator=vm.runInNewContext(source.slice(source.indexOf('const presets='),source.indexOf('const makePlayer'))+
    '\n(id,history,position)=>strategySignal(presetById.get(id),history,position)');
  const cases=[
    ['trend',[100,100.4],1],
    ['reverse',[100,100.4],-1],
    ['hold',[100,100.4],0],
    ['breakout',[100,100.01,100.02,100,100.01,100.02,100.05],1],
    ['revert',[100,100,100,100,100,100.1],-1],
    ['cross',[100,100,100,100,100,100,100,100.1],1],
    ['streak',[100,100.01,100.02,100.05],1],
    ['confirm',[100,100,100,100,100,100.01,100.04,100.05,100.08],1],
    ['squeeze',[100,100.01,100.02,100,100.01,100.02,100.05],1],
    ['pullback',[100,100,100,100.02,100.03,100.04,100.08,100.04,100.06],1],
  ];
  for(const [id,history,side] of cases)assert.equal(evaluator(id,history,0)?.side,side,id);
  const wide=[100,101,100,100,100,100,101.1];
  assert.equal(evaluator('breakout',wide,0).side,1);
  assert.equal(evaluator('squeeze',wide,0).side,0);
  assert.equal(evaluator('streak',[100,100.04,100.02,100.08],0).side,0);
  assert.equal(evaluator('confirm',[100,100,100,100,100,100.4,100.35,100.30,100.25],0).side,0);
  assert.equal(evaluator('pullback',[100,100,100,100,100,100,100.08,100.09,100.1],0).side,0);
  assert.equal(evaluator('cross',[100,100,100,100,100.1,100.15,100.2,100.25],0).side,0);
  assert.equal(evaluator('confirm',[100,100.04,100.08,100.09,100.11,100.14,100.2,null,100.3,100.5],0),null);
});


test('Beta only serves its own path and isolates accounts and rooms', async t=>{
  const port=await availablePort(), authDir=fs.mkdtempSync(path.join(os.tmpdir(),'jijiking-beta-test-'));
  const child=spawn(process.execPath,[resolve(__dirname,'../server.cjs')],{
    env:{...process.env,JIJIKING_BETA:'1',PORT:String(port),BIND_ADDRESS:'127.0.0.1',JIJIKING_AUTH_DIR:authDir}
  });
  t.after(()=>{child.kill();fs.rmSync(authDir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+port, base=origin+'/jijiking/beta/';
  let page;
  for(let i=0;i<50;i++){
    try{page=await fetch(base);break;}catch{await new Promise(r=>setTimeout(r,40));}
  }
  assert.equal(page?.status,200);
  assert.equal(page.headers.get('x-robots-tag'),'noindex');
  const html=await page.text();
  assert.match(html,/Beta · 游客试玩/);
  assert.equal((await fetch(base+'lobby.css')).status,200);
  assert.equal((await fetch(origin+'/jijiking/')).status,404);
  const redirect=await fetch(base.slice(0,-1)+'?room=FAKE',{redirect:'manual'});
  assert.equal(redirect.headers.get('location'),'/jijiking/beta/?room=FAKE');
  assert.deepEqual(await (await fetch(base+'api/auth/me')).json(),{username:null,avatar:null});
  assert.equal((await fetch(base+'api/auth/register',{method:'POST'})).status,415);
  const call=(action,fields={})=>fetch(base+'api/room',{method:'POST',body:JSON.stringify({action,...fields})});
  const room=await (await call('create',{nickname:'Beta 游客'})).json();
  assert.equal((await call('state',room)).status,200);
  assert.equal((await call('quoteMode',{...room,mode:'live'})).status,409);
  assert.equal((await fetch(origin+'/jijiking/api/room',{method:'POST',body:JSON.stringify({action:'state',...room})})).status,404);
  const {presets,signalSource}=await (await fetch(base+'api/strategies')).json();
  assert.match(signalSource,/function strategySignal/);
  const evaluateStudioCode=vm.runInNewContext(signalSource+'\nstrategySignal');
  assert.equal(evaluateStudioCode(presets[0],[100,101]).side,1);
  assert.equal(presets.length,10);
  assert.equal(new Set(presets.map(x=>x.id)).size,10);
  const elements=new Map(), sessionKeys=new Map(), localKeys=new Map();
  const makeElement=()=>({
    value:'', hidden:true, style:{}, dataset:{}, width:780,height:270, classList:{toggle(){}},
    addEventListener(){},setAttribute(){},removeAttribute(){},focus(){},checkValidity(){return true;},
    append(...items){this.children=items;},replaceChildren(...items){this.children=items;},querySelector(){return null;},
    getContext(){return {clearRect(){},beginPath(){},moveTo(){},lineTo(){},closePath(){},fill(){},fillText(){},stroke(){}};}
  });
  const el=id=>{
    if(!elements.has(id))elements.set(id,makeElement());
    return elements.get(id);
  };
  el('code').value='trend 0.002 2\nreverse 0.003 3\nhold 0 1';el('studioSlot').value='1';
  const storage=map=>({getItem:key=>map.get(key)??null,setItem:(key,v)=>map.set(key,v),removeItem:key=>map.delete(key)});
  const ctx=vm.createContext({
    document:{getElementById:el,createElement:makeElement,querySelector:()=>({prepend(){}})},location:{href:base},URL, navigator:{},
    Option:class {constructor(label,value){this.text=label;this.value=value;}},setInterval(){return 1;},clearInterval(){},
    sessionStorage:storage(sessionKeys),localStorage:storage(localKeys),fetch:(path,options)=>fetch(new URL(path,base),options)
  });
  const run=source=>vm.runInContext(source,ctx);
  run(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  await run('openWorkshop()');
  await run('accountReady');
  assert.match(html,/id="jiji-diamond"/);
  assert.equal(el('accountDiamondCard').hidden,false);
  assert.equal(el('accountDiamondValue').textContent,'注册赠 10 颗');
  run("accountName='Tester';studioAIState={available:true,diamonds:10,drafts:{}};paintStudioAI()");
  for(const id of ['accountDiamondValue','studioAIBalance']) assert.equal(el(id).textContent,'10 颗');
  run("studioAIState.diamonds=9;paintStudioAI()");
  for(const id of ['accountDiamondValue','studioAIBalance']) assert.equal(el(id).textContent,'9 颗');
  run("studioAIState.diamonds=0;paintStudioAI()");
  for(const id of ['accountDiamondValue','studioAIBalance']) assert.equal(el(id).textContent,'0 颗');
  run("studioAIState=null;studioAIBalanceError=true;paintStudioAI()");
  assert.equal(el('accountDiamondValue').textContent,'暂不可用');
  run('showAccount({username:null})');
  assert.equal(el('accountDiamondValue').textContent,'注册赠 10 颗');
  assert.equal(el('studioCatalog').children.length,10);
  for(const [i,preset] of presets.entries()){
    el('studioCatalog').children[i].onclick();
    assert.equal(el('studioPresetDetails').hidden,false);
    assert.equal(el('studioPresetName').textContent,preset.name);
    assert.ok(preset.explanation.length>18);
    assert.equal(el('studioPresetExplanation').textContent,preset.explanation);
    assert.ok(el('studioPresetConfig').textContent.includes(JSON.stringify(preset.type)));
    assert.ok(el('studioPresetConfig').textContent.includes(String(preset.threshold)));
    assert.equal(el('studioPresetSource').textContent,signalSource);
  }

  assert.match(html, /<button id="copyStrategyCode" type="button">复制代码<\/button>/);
  const copy=el('copyStrategyCode'), copyStatus=el('copyStrategyCodeStatus');
  let copied;
  ctx.navigator.clipboard={writeText:async text=>{copied=text;}};
  for(const i of [0,1]){
    el('studioCatalog').children[i].onclick();
    assert.equal(copyStatus.textContent,'');
    await copy.onclick();
    assert.equal(copied,el('studioPresetConfig').textContent+'\n\n'+signalSource);
    assert.equal(copyStatus.textContent,'已复制');
  }
  ctx.navigator.clipboard={writeText:async()=>{throw Error('denied');}};
  await copy.onclick();
  assert.match(copyStatus.textContent,/复制失败/);
  copy.dataset.sourceReady='false';
  ctx.navigator.clipboard={writeText:async()=>{assert.fail('No source available');}};
  await copy.onclick();
  assert.match(copyStatus.textContent,/没有可复制/);

  assert.equal(el('studioThreshold').value,'0.3');
  el('studioType').value='reverse';el('studioThreshold').value='0.15';el('studioLeverage').value='1.5';
  el('saveCustom').onclick();
  assert.match(el('workshopNotice').textContent,/草稿已保存/);
  assert.equal(localKeys.has('jijiking-beta-default-loadout'),false);
  await el('applyCustom').onclick();
  assert.deepEqual(JSON.parse(localKeys.get('jijiking-beta-default-loadout')),{presetId:'custom',index:1});
  run('session='+JSON.stringify(room)+';studioApplyInitial=true;');
  const initial=await (await call('state',room)).json();
  await run('render('+JSON.stringify(initial)+');loadoutJob');
  let state=await (await call('state',room)).json();
  assert.deepEqual(state.strategy,{type:'reverse',threshold:0.0015,leverage:1.5});
  el('studioLeverage').value='4';el('saveCustom').onclick();
  state=await (await call('state',room)).json();
  assert.equal(state.strategy.leverage,1.5);
  await run("studioPreset='pullback';applyStudio({presetId:studioPreset})");
  state=await (await call('state',room)).json();
  assert.equal(state.presetId,'pullback');
  assert.equal(el('arenaScreen').hidden,false);
  assert.equal((await call('addBot',room)).status,200);
  assert.equal((await call('start',room)).status,200);
  assert.equal((await call('loadout',{...room,presetId:'trend'})).status,409);
});

test('Beta AI accounts get 10 diamonds, pay only for validated drafts, and cannot overdraw', async t=>{
  const port=await availablePort(), authDir=fs.mkdtempSync(path.join(os.tmpdir(),'jijiking-ai-test-'));
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const env={...process.env,JIJIKING_BETA:'1',PORT:String(port),BIND_ADDRESS:'127.0.0.1',
    JIJIKING_AUTH_DIR:authDir,JIJIKING_ARK_API_KEY:'fixture',JIJIKING_ARK_MODEL:'fixture-model'};
  const boot=()=>spawn(process.execPath,['-e',`
    const assert=require('node:assert/strict');
    global.fetch=async (url,options)=>{
      assert.equal(url,'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
      assert.equal(options.headers.Authorization,'Bearer fixture');
      const sent=JSON.parse(options.body);
      assert.equal(sent.model,'fixture-model');
      const {prompt,previous}=JSON.parse(sent.messages[1].content);
      if(prompt==='network') throw Error('offline');
      if(prompt==='slow') await new Promise(r=>setTimeout(r,150));
      const rule=prompt==='unsupported'?{unsupported:true}:prompt==='invalid'?{type:'trend',threshold:9,leverage:2}:
        previous?{...previous,leverage:3}:{type:'trend',threshold:0.003,leverage:2};
      return {ok:true,json:async()=>({choices:[{finish_reason:'stop',message:{content:JSON.stringify(rule)}}]})};
    };
    require(${JSON.stringify(resolve(__dirname,'../server.cjs'))});
  `],{env});
  let child=boot();
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}fs.rmSync(authDir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+port+'/jijiking/beta/';
  const waitReady=async()=>{for(let i=0;i<60;i++){try{await fetch(base);return;}catch{await wait(25);}}assert.fail('no server');};
  await waitReady();
  const call=async(path,data,cookie='')=>{
    const headers={cookie};
    if(data!==undefined)headers['Content-Type']='application/json';
    return fetch(base+'api/'+path,{method:data===undefined?'GET':'POST',headers,body:JSON.stringify(data)});
  };
  const ai=(args,cookie)=>call('workshop/ai',args,cookie);
  const authData={username:'AI_Tester',password:'local-only-strong-password'};
  const signup=await call('auth/register',authData);
  assert.equal(signup.status,201);
  const header=signup.headers.get('set-cookie');
  assert.match(header,/^jijiking_beta_account=.+Path=\/jijiking\/beta\/; HttpOnly; SameSite=Strict; Secure/);
  const cookie=header.split(';')[0], other=(await call('auth/register',{...authData,username:'AI_Other'})).headers.get('set-cookie').split(';')[0];
  const wallet=async(c=cookie)=>(await (await ai(undefined,c)).json());
  assert.deepEqual(await wallet(),{available:true,diamonds:10,drafts:{}});
  assert.equal((await wallet(cookie.replace('jijiking_beta_account','jijiking_account'))).diamonds,null);
  const req=(n,prompt='生成顺势策略',more={})=>({slot:0,mode:'create',requestId:'12345678-abcd-1234-abcd-'+String(n).padStart(12,'0'),prompt,...more});
  assert.equal((await ai(req(0))).status,401);
  for(const [prompt,code] of [['unsupported',422],['network',502],['invalid',502]]){
    assert.equal((await ai(req(1,prompt),cookie)).status,code);
    assert.equal((await wallet()).diamonds,10);
  }
  const generated=await ai(req(2),cookie);
  assert.equal(generated.status,200);
  const {draft}=await generated.json();
  assert.deepEqual(draft,{type:'trend',threshold:0.003,leverage:2});
  assert.equal((await (await ai(req(2),cookie)).json()).diamonds,9);
  assert.equal((await ai(req(2,'different'),cookie)).status,409);
  const edited=await ai(req(3,'杠杆调为三倍',{mode:'edit',previous:draft}),cookie);
  assert.equal((await edited.json()).draft.leverage,3);
  assert.equal((await wallet()).diamonds,8);
  assert.deepEqual(await wallet(other),{available:true,diamonds:10,drafts:{}});
  child.kill();await once(child,'exit');child=boot();await waitReady();
  const restored=await wallet();
  assert.equal(restored.diamonds,8);
  assert.equal(restored.drafts[0].leverage,3);
  for(let n=4;n<=10;n++)assert.equal((await ai(req(n),cookie)).status,200);
  assert.equal((await wallet()).diamonds,1);
  const two=await Promise.all([ai(req(11,'slow'),cookie),ai(req(12,'slow'),cookie)]);
  assert.deepEqual(two.map(r=>r.status).sort(),[200,429]);
  assert.equal((await wallet()).diamonds,0);
  assert.equal((await ai(req(13),cookie)).status,409);
  const relogin=await call('auth/login',authData);
  assert.equal((await wallet(relogin.headers.get('set-cookie').split(';')[0])).diamonds,0);
  assert.equal((await call('auth/register',authData)).status,409);
  assert.equal(fs.existsSync(path.join(authDir,'accounts.json')),false);
});
