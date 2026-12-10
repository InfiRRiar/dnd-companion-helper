const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const temp=fs.mkdtempSync('/tmp/pet-book-browser-');
const cwd=require('node:path').resolve(__dirname,'..');
const port=require('node:crypto').randomInt(20000,60000);
const httpHost=process.env.TEST_PUBLIC_HTTP==='1'?'pets.test':'localhost';
const origin=`http://${httpHost}:${port}`;
const env={...process.env,DATABASE_PATH:`${temp}/test.sqlite3`,APP_ORIGIN:origin};
const PASSWORD='A browser password with spaces 42';
const legacyToken=JSON.parse(execFileSync('python3',['-c',`import os,json,time;from accounts import Store,default_state,digest;s=Store(os.environ['DATABASE_PATH']);state=default_state();state['profile']['name']='Старый персонаж';token='legacy-browser-test-session';db=s.connect();conn=db.__enter__();conn.execute('INSERT INTO users (id,name,state) VALUES (?,?,?)',('legacy-user','Старый игрок',json.dumps(state)));conn.execute('INSERT INTO sessions VALUES (?,?,?,?)',(digest(token),'legacy-user','legacy-csrf-token',int(time.time())+3600));db.__exit__(None,None,None);print(json.dumps(token))`],{env,cwd,encoding:'utf8'}));
const server=spawn('python3',['main.py','--host','127.0.0.1','--port',String(port)],{cwd,env,stdio:['ignore','ignore','pipe']});
let serverLog='';server.stderr.on('data',d=>serverLog+=d.toString());
const chrome=spawn(process.env.CHROME_BIN||'/usr/bin/google-chrome',['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP pets.test 127.0.0.1','--remote-debugging-pipe',`--user-data-dir=${temp}/chrome`],{stdio:['ignore','ignore','pipe','pipe','pipe']});
let chromeLog='';chrome.stderr.on('data',d=>chromeLog+=d.toString());
let sequence=0,buffer='',sessionId,navigations=0;
const pending=new Map(),errors=[];
chrome.stdio[4].on('data',data=>{
 buffer+=data.toString();let at;
 while((at=buffer.indexOf('\0'))>=0){const raw=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!raw)continue;const message=JSON.parse(raw);
  if(message.id){const p=pending.get(message.id);if(p){clearTimeout(p.timer);pending.delete(message.id);message.error?p.reject(Error(JSON.stringify(message.error))):p.resolve(message.result);}}
  if(message.method==='Page.frameNavigated'&&!message.params.frame.parentId)navigations++;
  if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.exception?.description||message.params.exceptionDetails.text);
 }
});
function cdp(method,params={},session=sessionId){return new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject,timer:setTimeout(()=>reject(Error('CDP timeout '+method)),15000)});chrome.stdio[3].write(JSON.stringify({id,method,params,...(session?{sessionId:session}:{})})+'\0');});}
async function evaluate(expression){if(expression.startsWith('(async()=>'))expression='await '+expression;const r=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,replMode:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(expression){for(let i=0;i<100;i++){try{if(await evaluate(expression))return;}catch{}await delay(60);}throw Error('Timed out: '+expression);}
async function click(action){await evaluate(`document.querySelector('[data-action="${action}"]').click()`);}
async function submit(name){await evaluate(`document.querySelector('dialog input[name="name"]').value=${JSON.stringify(name)};document.querySelector('dialog form').requestSubmit()`);}
async function reload(){const before=navigations;await cdp('Page.reload',{ignoreCache:true});for(let i=0;i<100&&navigations===before;i++)await delay(30);await until(`typeof state!=='undefined'&&!!state&&!!document.querySelector('[data-action="collections"]')`);}
async function cookie(token){await cdp('Network.setCookies',{cookies:[{name:'pet_session',value:token,url:origin,path:'/',httpOnly:true,sameSite:'Lax'}]});}
async function submitAuth(username,password=PASSWORD,confirmation=password){
  await evaluate(`document.querySelector('#auth-username').value=${JSON.stringify(username)};document.querySelector('#auth-password').value=${JSON.stringify(password)};if(document.querySelector('#auth-confirm'))document.querySelector('#auth-confirm').value=${JSON.stringify(confirmation)};document.querySelector('#auth-form').requestSubmit()`);
}
(async()=>{
 try{
  for(let i=0;i<80;i++){try{const r=await fetch(`http://127.0.0.1:${port}`);if(r.ok)break;}catch{}await delay(50);}
  const target=await cdp('Target.createTarget',{url:'about:blank'},null);
  const attached=await cdp('Target.attachToTarget',{targetId:target.targetId,flatten:true},null);sessionId=attached.sessionId;
  await cdp('Runtime.enable');await cdp('Page.enable');await cdp('Network.enable');
  await cdp('Page.navigate',{url:origin});await until(`!!document.querySelector('[data-action="collections"]')`);
  if(httpHost==='pets.test')assert.equal(await evaluate('window.isSecureContext'),false);
  assert.equal(await evaluate('state.collections[0].name'),'Питомцы');assert.equal(await evaluate('state.creatures.length'),0);
  assert.equal(await evaluate(`document.querySelector('[data-action="login"]').disabled`),false);
  await evaluate(`localStorage.removeItem(GUEST_KEY);localStorage.setItem(LEGACY_KEY,JSON.stringify({profile:{...defaultProfile(),name:'Локальный маг'},creatures:[{id:'old-pet',name:'Сова',subtitle:'Owl',metrics:[],sections:[]}],selected:null}));`);
  await reload();assert.equal(await evaluate('state.creatures[0].name'),'Сова');
  await click('collections');await click('new-collection');await submit('Кампания');
  assert.equal(await evaluate('state.collections.length'),2);assert.equal(await evaluate('activeCollection().name'),'Кампания');
  await click('new-creature');await submit('Ворон');
  assert.equal(await evaluate('current().name'),'Ворон');
  await click('library');await click('edit-collection');await submit('Тёмный лес');
  await reload();assert.equal(await evaluate('activeCollection().name'),'Тёмный лес');assert.equal(await evaluate('state.creatures[0].name'),'Ворон');
  await click('collections');await evaluate(`document.querySelector('[data-action="switch-collection"][data-id="pets"]').click()`);
  assert.equal(await evaluate('state.creatures[0].name'),'Сова');
  console.log('PASS guest migration, collection creation/rename/switch, card creation, reload');

  await click('register');
  await evaluate(`document.querySelector('#auth-username').value='bad name';document.querySelector('#auth-password').value=${JSON.stringify(PASSWORD)};document.querySelector('#auth-confirm').value=${JSON.stringify(PASSWORD)}`);
  assert.equal(await evaluate(`document.querySelector('#auth-form').checkValidity()`),false);
  const formScreenshot=await cdp('Page.captureScreenshot',{format:'png'});fs.writeFileSync(`${temp}/registration.png`,Buffer.from(formScreenshot.data,'base64'));
  await submitAuth('Alice',PASSWORD,PASSWORD+'different');
  assert.equal(await evaluate(`document.querySelector('#auth-error').textContent`),'Пароли не совпадают');
  await submitAuth('Alice');await until(`account?.username==='alice'&&!modal.open`);
  const aliceId=await evaluate('account.id');
  assert.equal(await evaluate('state.creatures.length'),0);
  assert.equal(await evaluate(`document.querySelector('.account-avatar>span').textContent`),'A');
  assert.equal(await evaluate(`JSON.stringify(localStorage).includes(${JSON.stringify(PASSWORD)})`),false);
  assert.equal(await evaluate(`!!document.querySelector('[data-action="set-credentials"]')`),false);
  await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  assert.equal(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'),true);
  console.log('PASS registration, password confirmation, account initials and no password in storage');

  assert.equal(await evaluate('!!document.querySelector("[data-action=transfer-guest]")'),true);
  await evaluate('window.confirm=()=>true');await click('transfer-guest');
  assert.equal(await evaluate('state.collections.length'),3);assert.equal(await evaluate('state.profile.name'),'Локальный маг');
  assert.equal(await evaluate('await flushSync()'),true);await reload();
  assert.equal(await evaluate('state.collections.length'),3);assert.equal(await evaluate('pending'),false);
  assert.equal(await evaluate('!!document.querySelector("[data-action=transfer-guest]")'),false);
  console.log('PASS account migration and persistence, no duplicate transfer');

  assert.equal(await evaluate(`(async()=>{state.profile.name='Первое';save();const first=flushSync();state.profile.name='Второе';save();await first;const remote=await api('/api/state');return remote.state.profile.name==='Второе'&&!pending;})()`),true);
  await evaluate(`(async()=>{const remote=await api('/api/state');remote.state.profile.name='Другой телефон';await api('/api/state',{method:'PUT',body:JSON.stringify(remote)});state.profile.name='Мои несохранённые правки';save();await flushSync();})()`);
  assert.equal(await evaluate('conflict'),true);assert.equal(await evaluate('pending'),true);
  await reload();assert.equal(await evaluate('state.profile.name'),'Мои несохранённые правки');assert.equal(await evaluate('conflict'),true);
  assert.equal(await evaluate('(await api("/api/state")).state.profile.name'),'Другой телефон');
  await evaluate('window.confirm=()=>true');await click('reload-account');await until(`state.profile.name==='Другой телефон'`);
  console.log('PASS serialized saves, version conflict and draft recovery');

  await cdp('Network.deleteCookies',{name:'pet_session',url:origin});
  await evaluate(`state.profile.name='После истечения';save();`);assert.equal(await evaluate('await flushSync()'),false);
  assert.equal(await evaluate('sessionExpired'),true);
  await click('login');await submitAuth('ALICE', 'wrong password');
  await until(`document.querySelector('#auth-error')?.hidden===false`);
  assert.equal(await evaluate(`document.querySelector('#auth-error').textContent`),'Неверный логин или пароль');
  await submitAuth('ALICE');await until(`account?.username==='alice'&&!modal.open&&!pending`);
  assert.equal(await evaluate('state.profile.name'),'После истечения');
  console.log('PASS wrong-password feedback and draft recovery after password login');

  await click('import-url');
  await evaluate(`window.realFetch=window.fetch;window.fetch=(url,options)=>url==='/api/import'?new Promise(resolve=>window.finishImport=resolve):window.realFetch(url,options);document.querySelector('#url').value='https://dnd.su/bestiary/1-owl/';document.querySelector('#url-form').requestSubmit();closeModal();`);
  await click('logout');await until('account===null');
  await evaluate(`finishImport(new Response(JSON.stringify({name:'Импорт из прошлого аккаунта',sections:[],metrics:[]})));window.fetch=window.realFetch;`);
  await delay(50);assert.equal(await evaluate(`state.collections.some(c=>c.creatures.some(p=>p.name==='Импорт из прошлого аккаунта'))`),false);
  assert.equal(await evaluate('state.profile.name'),'Локальный маг');
  assert.equal(await evaluate(`localStorage.getItem('pet-book-v4:user:'+${JSON.stringify(aliceId)})`),null);
  await click('register');await submitAuth('Bob');await until(`account?.username==='bob'&&!modal.open`);
  assert.equal(await evaluate('state.collections.length'),1);assert.equal(await evaluate('state.creatures.length'),0);
  assert.equal(await evaluate('state.profile.name'),'Мой персонаж');
  await evaluate(`importData({version:4,collections:[{name:'Резервная коллекция',creatures:[]}],profile:defaultProfile()});save()`);
  assert.equal(await evaluate('state.collections.length'),2);assert.equal(await evaluate('await flushSync()'),true);
  await evaluate(`const beforeImport=JSON.stringify(state.profile);try{importData({profile:{...defaultProfile(),name:'Неверный импорт'},collections:[null]});}catch{}if(JSON.stringify(state.profile)!==beforeImport)throw Error('Failed import modified profile');`);
  await evaluate(`importData({creatures:[{name:'Кот',metrics:[],sections:[]}]});save();selected=null;save();render()`);
  assert.equal(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'),true);
  const screenshot=await cdp('Page.captureScreenshot',{format:'png'});fs.writeFileSync(`${temp}/mobile.png`,Buffer.from(screenshot.data,'base64'));
  await evaluate('window.confirm=()=>true');await click('edit-collection');await click('delete-collection');
  assert.equal(await evaluate('state.collections.length'),1);await click('edit-collection');
  assert.equal(await evaluate('!!document.querySelector("[data-action=delete-collection]")'),false);
  await click('close');assert.equal(await evaluate('await flushSync()'),true);
  console.log('PASS logout isolation, second account defaults, JSON imports and mobile layout');

  await click('logout');await until('account===null');
  await cookie(legacyToken);await reload();
  assert.equal(await evaluate('account.username'),null);
  assert.equal(await evaluate('state.profile.name'),'Старый персонаж');
  await click('set-credentials');await submitAuth('Legacy_Player');
  await until(`account?.username==='legacy_player'&&!modal.open`);
  assert.equal(await evaluate('account.id'),'legacy-user');
  assert.equal(await evaluate('state.profile.name'),'Старый персонаж');
  await click('logout');await until('account===null');
  await click('login');await submitAuth('legacy_player');await until(`account?.username==='legacy_player'&&!modal.open`);
  assert.equal(await evaluate('state.profile.name'),'Старый персонаж');
  console.log('PASS legacy account keeps collections after setting username/password');
  await cdp('Network.deleteCookies',{name:'pet_session',url:origin});
  await click('logout');await until('account===null');
  console.log('PASS logout after an expired session without pending changes');
  assert.deepEqual(errors,[]);
  console.log(`Browser checks complete; screenshot: ${temp}/mobile.png`);
 }catch(error){console.error(error.stack);console.error(serverLog.slice(-3000));console.error(chromeLog.slice(-1000));process.exitCode=1;}
 finally{chrome.kill('SIGTERM');server.kill('SIGTERM');for(const p of pending.values())clearTimeout(p.timer);}
})();
