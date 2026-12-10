const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('fixed release endpoint: noop, verified deploy, failed health rollback and no retry', t => {
  const root = mkdtempSync(path.join(os.tmpdir(),'jj-release-test-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const p = name => path.join(root,name);
  for(const d of ['bin','live','state','remote']) mkdirSync(p(d));
  const write = (name,value,mode) => writeFileSync(p(name),value,{mode});
  const read = name => readFileSync(p(name),'utf8');
  const tool = (name,body) => write('bin/'+name,'#!/usr/bin/env bash\nset -eu\n'+body,0o700);
  const hash = content => createHash('sha256').update(content).digest('hex');
  const oldHtml='<h1>old</h1>\n', oldServer='module.exports=1;\n';
  const newHtml='<h1>new</h1>\n', newServer='module.exports=2;\n';
  const commit='b'.repeat(40);
  const manifest=(sha,html,server) => [sha,hash(html),hash(server)].join('\t')+'\n';
  write('live/index.html',oldHtml);
  write('live/server.cjs',oldServer);
  write('restart','');
  write('deploy.sh',readFileSync(path.join(__dirname,'../ops/jijiking-release.sh'),'utf8')
    .replace('live=/opt/jijiking state=/var/lib/jijiking-release','live="$ROOT/live" state="$ROOT/state"'));
  tool('systemctl',[
    'case "$*" in',
    '  *WorkingDirectory*) echo "$ROOT/live" ;;',
    '  *MainPID*) echo "$NODE_PID" ;;',
    '  *"-p User"*) echo jijiking ;;',
    '  *restart*) echo restart >> "$ROOT/restart" ;;',
    'esac'
  ].join('\n'));
  tool('curl',[
    'url= out=',
    'while (( $# )); do case "$1" in',
    '  http*) url="$1"; shift ;;',
    '  -o) out="$2"; shift 2 ;;',
    '  *) shift ;;',
    'esac; done',
    'case "$url" in',
    '  */ops/production-release.tsv?ref=production-release) cat "$ROOT/manifest" ;;',
    '  http://127.0.0.1:3737/*) [[ ! -e "$ROOT/fail-health" ]]; cp "$ROOT/live/index.html" "$out" ;;',
    '  https://api.github.com/repos/zhouying0723-oss/jijiking/contents/*) file=${url##*/}; cp "$ROOT/remote/${file%%[?]*}" "$out" ;;',
    '  *) exit 2 ;;',
    'esac'
  ].join('\n'));
  tool('runuser','shift 3; exec "$@"');
  tool('sleep','exit 0');
  const run = () => spawnSync('bash',[p('deploy.sh')],{encoding:'utf8',timeout:5000,env:{
    ...process.env,ROOT:root,NODE_PID:String(process.pid),PATH:p('bin')+':'+process.env.PATH
  }});
  write('manifest',manifest('a'.repeat(40),oldHtml,oldServer));
  assert.equal(run().status,0);
  assert.equal(read('restart'),'');
  write('manifest','bad manifest');
  assert.equal(run().status,1);
  assert.equal(read('restart'),'');
  write('remote/index.html',newHtml);
  write('remote/server.cjs','bad download');
  write('manifest',manifest(commit,newHtml,newServer));
  assert.equal(run().status,1);
  assert.equal(read('live/index.html'),oldHtml);
  assert.equal(read('restart'),'');
  write('remote/server.cjs',newServer);
  let result=run();
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/DEPLOY OK/);
  assert.equal(read('live/server.cjs'),newServer);
  assert.equal(read('restart'),'restart\n');
  write('remote/index.html',oldHtml);
  write('remote/server.cjs',oldServer);
  write('manifest',manifest('a'.repeat(40),oldHtml,oldServer));
  write('fail-health','');
  result=run();
  assert.equal(result.status,1);
  assert.match(result.stderr,/rolled back/);
  assert.equal(read('live/server.cjs'),newServer);
  assert.equal(read('restart'),'restart\nrestart\nrestart\n');
  assert.equal(run().status,0);
  assert.equal(read('restart'),'restart\nrestart\nrestart\n');
});
