const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const { test } = require('node:test');
const { resolve } = require('node:path');
const vm = require('node:vm');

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
  const child = spawn(process.execPath, ['-e', `
    let offset=0, tick;
    const now=Date.now.bind(Date);
    Date.now=()=>now()+offset;
    Math.random=()=>.9;
    const interval=global.setInterval;
    global.setInterval=(fn, delay, ...args)=>{
      if(delay===1000) tick=fn;
      return interval(fn, delay, ...args);
    };
    require(process.argv[1]);
    process.on('message', ({ advance, ticks })=>{
      for(let i=0;i<ticks;i++){offset+=advance;tick();}
      process.send('advanced');
    });
  `, resolve(__dirname, '../server.cjs')], {
    env:{...process.env,PORT:String(port),BIND_ADDRESS:'127.0.0.1'},
    stdio:['ignore','ignore','inherit','ipc']
  });
  t.after(() => child.kill());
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
  assert.equal((await fetch(base+'lobby.css')).status,200);

  async function request(action,fields={},status=200) {
    const response = await fetch(base+'api/room',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action,...fields})
    });
    assert.equal(response.status,status);
    return response.json();
  }
  async function advance(ms,ticks) {
    const message=once(child,'message');
    child.send({advance:ms,ticks});
    assert.equal((await message)[0],'advanced');
  }

  // Exercise the real inline UI code against the test server without a browser.
  const elements=new Map(), storage=new Map();
  const element=id=>{
    if(!elements.has(id)) elements.set(id,{
      value:'', style:{}, classList:{toggle(){}}, addEventListener(){},
      setAttribute(){}, removeAttribute(){}, replaceChildren(){},
      getContext(){return {clearRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){}};}
    });
    return elements.get(id);
  };
  element('code').value='hold 0 1\nhold 0 1\nhold 0 1';
  const context=vm.createContext({
    document:{getElementById:element}, location:{href:base}, URL,
    Option:class {}, setInterval(){return 1;}, clearInterval(){},
    sessionStorage:{getItem:key=>storage.get(key),setItem:(key,v)=>storage.set(key,v),removeItem:key=>storage.delete(key)},
    fetch:(path,options)=>fetch(new URL(path,base),options)
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],context);
  await element('duel').onclick();
  const host=JSON.parse(storage.get('jijiking-room'));
  let state=await request('state',host);
  const render=state=>vm.runInContext('render('+JSON.stringify(state)+')',context);
  render(state);
  assert.equal(state.phase,'waiting');
  assert.equal(state.playerCount,1);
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
  await request('addBot',host,409);
  await element('botToggle').onclick();
  assert.equal((await request('state',host)).playerCount,1);
  assert.equal(element('startRoom').disabled,true);

  const shared=await request('create');
  const guest=await request('join',{code:shared.code});
  await request('addBot',guest,403);
  await request('addBot',shared);
  await request('removeBot',guest,403);
  render(await request('state',guest));
  assert.equal(element('botToggle').hidden,true);
  assert.equal((await request('state',guest)).standings.filter(p=>p.bot).length,1);
  await request('join',{code:shared.code});
  await request('join',{code:shared.code},409);
  await request('removeBot',shared);
  await request('join',{code:shared.code});
  await request('addBot',shared,409);
  assert.equal((await request('start',shared)).playerCount,4);

  render(await request('state',host));
  await element('botToggle').onclick();
  await element('startRoom').onclick();
  state=await request('state',host);
  assert.equal(state.phase,'prep');
  assert.ok(state.seconds>0 && state.seconds<=30);
  assert.equal(element('prep').hidden,false);
  assert.equal(element('botToggle').hidden,true);
  await request('removeBot',host,409);
  await element('ready').onclick();
  assert.equal((await request('state',host)).loaded,true);

  await advance(31000,1);
  await advance(1000,19);
  state=await request('state',host);
  assert.equal(state.phase,'live');
  assert.equal(state.value,100000);
  assert.ok(state.seconds>540 && state.seconds<=600);
  assert.notEqual(state.standings.find(p=>p.bot).value,100000);
  assert.equal((await request('control',{...host,control:'pause'})).paused,true);
  assert.equal((await request('control',{...host,control:'switch',slot:2})).active,2);
  assert.equal((await request('control',{...host,control:'pause'})).paused,false);
  await advance(601000,1);
  state=await request('state',host);
  assert.equal(state.phase,'done');
  assert.equal(state.seconds,0);
  assert.equal(state.standings[0].rank,1);
  assert.equal(state.standings[0].bot,true);
  assert.equal(state.standings.find(p=>p.own).rank,2);
  vm.runInContext('render('+JSON.stringify(state)+')',context);
  assert.match(element('status').textContent,/第 2 名/);
  assert.match(element('rankNote').textContent,/急急机器人/);
  assert.equal(element('duel').disabled,false);
  await request('control',{...host,control:'pause'},409);
  assert.equal((await request('state',shared)).phase,'done');
});
