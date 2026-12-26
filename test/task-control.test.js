'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {writeTaskReceipt} = require('../lib/task-receipt');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'paired-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root = path.join(base,'candidate'), controlRoot = path.join(base,'previous');
  const command = 'node --test price.test.js';
  for (const dir of [root,controlRoot]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,'price.js'), 'module.exports=()=>'+(dir===root?42:41));
  }
  const setTest = (body, dirs=[root,controlRoot]) => {
    for(const dir of dirs) fs.writeFileSync(path.join(dir,'price.test.js'),
      "const assert=require('node:assert/strict'); require('node:test')('invoice total',()=>{"+body+"});");
  };
  const check = () => writeTaskReceipt({root,command,controlRoot,taskId:'price',checkCanFail:true});
  setTest("assert.equal(require('./price')(),42);");
  return {base,root,controlRoot,command,setTest,check};
}

test('accepts the exact regression test only when the broken copy fails its assertion', t=>{
  const {check,setTest,controlRoot} = fixture(t);
  const positive = check();
  assert.equal(positive.passed,true,JSON.stringify(positive));
  assert.equal(JSON.parse(fs.readFileSync(positive.receiptFile)).control.test,'invoice total');
  for (const body of [
    'const stub=()=>42;assert.equal(stub(),42);',
    "assert.ok(require('./price'));",
    "if(require('./price')()!==42)throw Error('setup failure');",
  ]) {
    setTest(body);
    assert.equal(check().reason,'control_failed');
  }
  setTest('assert.fail();',[controlRoot]);
  assert.equal(check().reason,'invalid_control');
});

test('real task ready keeps the claim after a mock-only test and saves paired proof for a regression',t=>{
  const {base,root,controlRoot,command,setTest}=fixture(t);
  const cli = (...args) => {
    const run=spawnSync(process.execPath,[path.resolve(__dirname,'../bin/atris.js'),'task',...args,'--json'],{
      cwd:root, encoding:'utf8', env:{...process.env,HOME:base,ATRIS_TASKS_DB:path.join(base,'tasks.db'),ATRIS_SKIP_UPDATE_CHECK:'1'}
    });
    try{return JSON.parse(run.stdout);}catch{assert.fail(run.stderr+run.stdout);}
  };
  fs.mkdirSync(path.join(root,'atris'));
  fs.writeFileSync(path.join(root,'atris','atris.md'),'# shop');
  const id=cli('add','Calculate the invoice total').task.display_id;
  cli('claim',id,'--as','tester');
  const ready=()=>cli('ready',id,'--as','tester','--verify',command,'--control-root',controlRoot,
    '--result','Customers now see the correct invoice total before payment.','--full');
  setTest('assert.equal(42,42);');
  assert.equal(ready().reason,'control_failed');
  setTest("assert.equal(require('./price')(),42);");
  assert.equal(ready().task.status,'review');
});
