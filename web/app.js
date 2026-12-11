const LEGACY_KEY = 'pet-book-v1';
const GUEST_KEY = 'pet-book-v4:guest';
let KEY = GUEST_KEY;
const uid = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const safeHref = value => { try { const url = new URL(value); return url.protocol === 'https:' ? url.href : ''; } catch { return ''; } };
function battleFamiliarTemplate() {
  return {
    variables: {SLOT: 2},
    choices: [{id: uid(), name: 'Форма фамильяра', selected: '', options: [{label: 'Могучий', key: 'POWERFUL'}, {label: 'Скрытный', key: 'STEALTHY'}, {label: 'Летучий', key: 'FLYING'}]}],
    metrics: [
      {icon: '♜', label: 'Класс защиты', formula: '11 + [SLOT] + 2 * [POWERFUL]', note: ''},
      {icon: '♡', label: 'Хиты', formula: '20 + 10 * [POWERFUL] + 5 * max(0, [SLOT] - 2)', note: ''},
      {icon: 'ϟ', label: 'Инициатива', formula: '[F_DEX]', signed: true, note: ''}
    ],
    perception: {formula: '10 + [PERCEPTION_BONUS]'},
    perceptionBonus: null,
    speeds: {walk: {value: 40, note: ''}, swim: {value: 30, note: ''}, fly: {value: 30, note: '', onlyVariable: 'FLYING'}},
    defenses: {damageImmunities: [], conditionImmunities: ['Испуганный', 'Очарованный'], resistances: [], vulnerabilities: []},
    sections: [
      {id: uid(), title: 'Действия', kind: 'cards', items: [
        {id: uid(), title: 'Раздирание', tag: '', meta: 'Рукопашная атака · 5 фт. · Силовой урон', description: 'Бросок рукопашной атаки. Бонус к попаданию равен вашему модификатору атаки заклинанием. При попадании наносит силовой урон.', rolls: [{label: 'На попадание', formula: '1d20 + [CHAR]'}, {label: 'На урон', formula: '1d8 + 3 + [LVL]'}], note: 'Урон бросается отдельно после подтверждения попадания.'},
        {id: uid(), title: 'Мультиатака', tag: '', meta: '', description: 'Фамильяр совершает атаки Раздиранием в количестве, равном половине уровня заклинания (округляя вниз). Одну из них он может заменить Рыском, если он доступен.', rolls: []},
        {id: uid(), title: 'Рыск', tag: 'Только Скрытный', onlyVariable: 'STEALTHY', meta: '', description: 'Фамильяр перемещается на расстояние до половины своей Скорости, не Провоцируя атак. В конце этого перемещения он может совершить действие Затаивание.', rolls: []}
      ]},
      {id: uid(), title: 'Характеристики', kind: 'stats', items: [['СИЛ', 16], ['ЛОВ', 16], ['ТЕЛ', 12], ['ИНТ', 8], ['МДР', 13], ['ХАР', 10]].map(([label, score]) => ({label, scoreFormula: String(score), saveFormula: '[MOD]'}))},
      {id: uid(), title: 'Особенности', kind: 'cards', items: [
        {id: uid(), title: 'Облёт', tag: 'Только Летучий', onlyVariable: 'FLYING', description: 'Фамильяр не Провоцирует атак, когда вылетает из вражеской досягаемости.', rolls: []},
        {id: uid(), title: 'Талантливый', tag: '', description: 'Добавляйте половину уровня заклинания (округляя вниз) ко всем проверкам характеристик и спасброскам фамильяра.', rolls: []}
      ]},
      {id: uid(), title: 'Сведения', kind: 'info', items: [
        {label: 'Языки', value: 'Понимает языки, которые вы знаете.'},
        {label: 'Опасность', value: 'Нет (опыт 0; бонус владения равен вашему).'}
      ]}
    ]
  };
}
let state;
let storageAvailable = true;
let account = null, csrf = null, loginAvailable = false, sessionExpired = false;
let leavingAccount = false, authBusy = false;
let revision = 0, pending = false, syncing = null, syncTimer, syncError = '', conflict = false;
const ABILITIES = [['STR','СИЛ'],['DEX','ЛОВ'],['CON','ТЕЛ'],['INT','ИНТ'],['WIS','МДР'],['CHA','ХАР']];
const defaultProfile = () => ({name:'Мой персонаж',level:5,spellLevel:3,spellAbility:'CHA',abilities:{STR:10,DEX:10,CON:10,INT:10,WIS:10,CHA:14}});
function activeCollection(){return state.collections.find(c=>c.id===state.activeCollection);}
function prepareState(data){
  if(!data||typeof data!=='object')data={};
  if(!Array.isArray(data.collections)||!data.collections.length){
    data={version:4,profile:data.profile||defaultProfile(),collections:[{id:'pets',name:'Питомцы',creatures:Array.isArray(data.creatures)?data.creatures:[],selected:data.selected||null}],activeCollection:'pets'};
  }
  data.version=4;
  data.profile ||= defaultProfile();
  if(!data.collections.some(c=>c.id===data.activeCollection))data.activeCollection=data.collections[0].id;
  for(const collection of data.collections){
    collection.creatures ||= [];
    for(const creature of collection.creatures)upgradeCreature(creature);
    if(!collection.creatures.some(c=>c.id===collection.selected))collection.selected=null;
  }
  // Existing editors always operate on the active collection.
  Object.defineProperty(data,'creatures',{configurable:true,get(){return this.collections.find(c=>c.id===this.activeCollection).creatures;},set(value){this.collections.find(c=>c.id===this.activeCollection).creatures=value;}});
  return data;
}
function readLocal(key){try{return JSON.parse(localStorage.getItem(key));}catch{storageAvailable=false;return null;}}
function guestState(){const guest=prepareState(readLocal(GUEST_KEY)||readLocal(LEGACY_KEY));guest.deviceId ||= uid();return guest;}
const SPEED_MODES = [['walk','Ходьба','walk'],['swim','Плавание','swim'],['climb','Лазание','climb'],['fly','Полёт','flight'],['burrow','Копание','burrow']];
function parseSpeedText(value){const speeds={},rest=[];for(const part of String(value||'').split(',')){const piece=part.trim();if(!piece)continue;const match=piece.match(/^(?:(плавания|плавание|лазания|лазание|полёта|полета|полёт|полет|копания|копание|рытья|рытьё|рытье|ходьба|ходьбы)\s+)?(\d+)\s*(?:футов|фута|фут|фт\.?)(?=\s|$|\(|;)(.*)$/i);if(!match){rest.push(piece);continue;}const name=(match[1]||'').toLocaleLowerCase(),mode=/плав/.test(name)?'swim':/лаз/.test(name)?'climb':/пол/.test(name)?'fly':/коп|рыт/.test(name)?'burrow':'walk';if(speeds[mode]){rest.push(piece);continue;}speeds[mode]={value:Number(match[2]),note:match[3].trim().replace(/^[\s();.]+|[\s();.]+$/g,'')};}return {speeds,rest};}
function defenseItems(value){return String(value||'').replaceAll('?','').split(/[,;]/).map(x=>x.trim()).filter(Boolean);}
function parseSkillsText(value){const skills=[],rest=[];for(const part of String(value||'').split(/[,;]/)){const piece=part.trim().replace(/^\.+|\.+$/g,'').trim();if(!piece)continue;const match=piece.match(/^(.+?)\s*([+−-]?\d+)(?:\s*\(([^)]+)\))?$/);if(!match){rest.push(piece);continue;}const label=match[1].replace(/^[\s:—–.]+|[\s:—–.]+$/g,'');if(!label){rest.push(piece);continue;}const bonus=Number(match[2].replace('−','-')),note=(match[3]||'').trim();skills.push({label,bonus,...(note?{note}:{})});}return {skills,rest};}
const CONDITION_NAME_PATTERN=/бессознател|испуган|истощ|невидим|недееспособ|оглох|окамен|опрокинут|опутан|ослепл|отравлен|очарован|ошеломл|парализ|схвачен/i;
function splitLegacyImmunities(value){const damage=[],conditions=[];for(const item of Array.isArray(value)?value: String(value||'').split(/[,;]/)){const clean=String(item).replaceAll('?','').trim();if(clean)((CONDITION_NAME_PATTERN.test(item)||String(item).includes('?'))?conditions:damage).push(clean);}return {damage,conditions};}
function plainInitiative(value,bonus){const match=String(value||'').match(/^\s*([+-]?\d+)\s*(?:\(\s*(\d+)\s*\))?\s*$/);return !!match&&Number(match[1])===Number(bonus)&&(match[2]===undefined||Number(match[2])===10+Number(bonus));}
function upgradeCreature(creature) {
  creature.speeds ||= {};
  creature.defenses ||= {};
  creature.defenses.damageImmunities ||= [];
  creature.defenses.conditionImmunities ||= [];
  creature.defenses.resistances ||= [];
  creature.defenses.vulnerabilities ||= [];
  if(Array.isArray(creature.defenses.immunities)){const old=splitLegacyImmunities(creature.defenses.immunities);for(const item of old.damage)if(!creature.defenses.damageImmunities.includes(item))creature.defenses.damageImmunities.push(item);for(const item of old.conditions)if(!creature.defenses.conditionImmunities.includes(item))creature.defenses.conditionImmunities.push(item);delete creature.defenses.immunities;}
  let perception=creature.perception||null;
  const migratedSkills=[];
  for(const s of creature.sections||[])if(s.kind==='info'){
    const remaining=[];
    for(const row of s.items||[]){const label=String(row.label||'').trim().toLocaleLowerCase(),value=String(row.value||'');
      if(label==='скорость'&&value&&!row.formula){const parsed=parseSpeedText(value);for(const [mode,entry] of Object.entries(parsed.speeds))creature.speeds[mode] ||= entry;if(parsed.rest.length)remaining.push({...row,label:'Прочая скорость',value:parsed.rest.join(', ')});continue;}
      if(s.title==='Скорость'&&{ходьба:'walk',плавание:'swim',лазание:'climb',полёт:'fly',полет:'fly',копание:'burrow',копания:'burrow'}[label]){const mode={ходьба:'walk',плавание:'swim',лазание:'climb',полёт:'fly',полет:'fly',копание:'burrow',копания:'burrow'}[label];creature.speeds[mode] ||= {value:row.value||'',formula:row.formula||'',note:'',onlyVariable:row.onlyVariable||''};continue;}
      if(label==='чувства'&&value){const match=value.match(/пассивное\s+восприятие\s*(\d+)/i);if(match){perception ||= {value:Number(match[1])};const leftover=(value.slice(0,match.index)+value.slice(match.index+match[0].length)).replace(/^[\s,;]+|[\s,;]+$/g,'');if(leftover)remaining.push({...row,value:leftover});continue;}}
      if(label==='навыки'&&value&&!row.formula){const parsed=parseSkillsText(value);if(parsed.skills.length){migratedSkills.push(...parsed.skills);const perc=parsed.skills.find(skill=>skill.label.toLocaleLowerCase()==='восприятие');if(perc&&(creature.perceptionBonus===undefined||creature.perceptionBonus===null))creature.perceptionBonus=perc.bonus;if(parsed.rest.length)remaining.push({...row,value:parsed.rest.join(', ')});continue;}if(creature.perceptionBonus===undefined||creature.perceptionBonus===null){const skill=value.match(/Восприятие\s*([+−-]\d+)/i);if(skill)creature.perceptionBonus=Number(skill[1].replace('−','-'));}}
      if(!row.formula&&(label.startsWith('иммунитет')||label.startsWith('уязвимост')||(label.startsWith('сопротивлен')&&label.includes('урон')))){if(label.startsWith('иммунитет')){const old=splitLegacyImmunities(value);if(label.includes('состояни'))old.conditions.push(...old.damage.splice(0));if(label.includes('к урону'))old.damage.push(...old.conditions.splice(0));for(const item of old.damage)if(!creature.defenses.damageImmunities.includes(item))creature.defenses.damageImmunities.push(item);for(const item of old.conditions)if(!creature.defenses.conditionImmunities.includes(item))creature.defenses.conditionImmunities.push(item);}else{const key=label.startsWith('сопротивлен')?'resistances':'vulnerabilities';for(const item of defenseItems(value))if(!creature.defenses[key].includes(item))creature.defenses[key].push(item);}continue;}
      remaining.push(row);
    }
    s.items=remaining;
  }
  if(migratedSkills.length){
    creature.sections ||= [];
    let statsSection=creature.sections.find(s=>s.kind==='stats');
    if(!statsSection){statsSection={id:uid(),title:'Характеристики',kind:'stats',items:[],skills:[]};creature.sections.unshift(statsSection);}
    statsSection.skills ||= [];
    for(const skill of migratedSkills)if(!statsSection.skills.some(x=>String(x.label||'').toLocaleLowerCase()===skill.label.toLocaleLowerCase()))statsSection.skills.push(skill);
  }
  creature.sections=(creature.sections||[]).filter(s=>s.title!=='Скорость'||s.items.length);
  creature.perception=perception||{formula:'10 + [PERCEPTION_BONUS]'};
  for (const section of creature.sections || []) if (section.kind === 'stats') for (const row of section.items) delete row.modFormula;
  for (const section of creature.sections || []) {
    if (section.kind === 'info') for (const row of section.items) if (row.label?.toLocaleLowerCase() === 'иммунитеты' && row.value) {
      row.value = row.value.replaceAll('?', '').replace(/\s+([,;])/g, '$1').replace(/\s{2,}/g, ' ').trim();
    }
    if (section.kind === 'cards') for (const item of section.items) {
      const usage = item.title?.match(/\((\d+)\s*\/\s*день[^)]*\)/i);
      if (usage && !item.usesMax) {
        item.usesMax = Number(usage[1]);
        item.usesRemaining = item.usesMax;
        item.title = item.title.replace(usage[0], '').trim();
        if (!item.tag?.includes(usage[0].slice(1, -1))) item.tag = [item.tag, usage[0].slice(1, -1)].filter(Boolean).join(' · ');
      }
      if (Number.isInteger(item.usesMax) && item.usesRemaining === undefined) item.usesRemaining = item.usesMax;
    }
  }
  if (Object.hasOwn(creature, 'form')) {
    const selected = {powerful:'POWERFUL',stealthy:'STEALTHY',flying:'FLYING'}[creature.form] || '';
    if (!creature.choices?.length) creature.choices = [{id:uid(),name:'Форма фамильяра',selected,options:[{label:'Могучий',key:'POWERFUL'},{label:'Скрытный',key:'STEALTHY'},{label:'Летучий',key:'FLYING'}]}];
    delete creature.form;
    for (const section of creature.sections || []) if (section.kind === 'info') for (const row of section.items) if (row.onlyForm) {
      row.onlyVariable = {powerful:'POWERFUL',stealthy:'STEALTHY',flying:'FLYING'}[row.onlyForm] || '';
      delete row.onlyForm;
    }
  }
  creature.choices ||= [];
  let importedFromDnd = false;
  try {importedFromDnd = ['dnd.su','www.dnd.su','next.dnd.su','5e14.dnd.su'].includes(new URL(creature.source).hostname);} catch {}
  if (importedFromDnd) {
    const metrics = (creature.metrics || []).filter(metric => metric.value && !metric.formula);
    for (const section of creature.sections || []) if (section.kind === 'info' && section.title === 'Сведения') {
      section.items = section.items.filter(row => !metrics.some(metric =>
        metric.label?.trim().toLocaleLowerCase() === row.label?.trim().toLocaleLowerCase() &&
        (row.value?.replace(/\s+/g,' ').trim() === metric.value.trim() ||
         (metric.label?.trim().toLocaleLowerCase()==='инициатива'&&plainInitiative(row.value,metric.value)))));
    }
  }
}
let selected = null;
const app = document.querySelector('#app');
const modal = document.querySelector('#modal');
const modalContent = document.querySelector('#modal-content');
function persistLocal(){
  try {localStorage.setItem(KEY,JSON.stringify(account?{state,revision,pending}:state));storageAvailable=true;return true;}
  catch {storageAvailable=false;toast('Не удалось сохранить данные на устройстве. Экспортируйте JSON для копии.');return false;}
}
function save(){
  activeCollection().selected=selected;
  if(account){pending=true;if(!conflict&&!sessionExpired)syncError='';clearTimeout(syncTimer);syncTimer=setTimeout(()=>flushSync(),450);}
  const saved=persistLocal();updateSyncStatus();return saved;
}
function syncStatus(){
  if(!account)return storageAvailable?'Изменения сохраняются на этом устройстве':'Сохранение недоступно — экспортируйте JSON';
  if(syncError)return syncError;
  if(pending||syncing)return 'Сохраняем изменения в аккаунте…';
  return storageAvailable?'Изменения сохранены в аккаунте':'Сохранено в аккаунте; локальная копия недоступна';
}
function updateSyncStatus(){
  document.querySelectorAll('[data-sync-status]').forEach(el=>el.textContent=syncStatus());
  const retry=document.querySelector('[data-action="retry-sync"]');if(retry)retry.hidden=!syncError;
  const reload=document.querySelector('[data-action="reload-account"]');if(reload)reload.hidden=!conflict;
  const reauth=document.querySelector('[data-reauth]');if(reauth)reauth.hidden=!sessionExpired;
}
async function api(url,options={}){
  const response=await fetch(url,{...options,cache:'no-store',headers:{'Content-Type':'application/json',...(csrf?{'X-CSRF-Token':csrf}:{}),...options.headers}});
  const data=await response.json();
  if(!response.ok){const error=Error(data.error||'Не удалось выполнить запрос');error.status=response.status;throw error;}
  return data;
}
async function flushSync(){
  clearTimeout(syncTimer);
  if(syncing)return syncing;
  if(!account||!pending)return true;
  if(conflict)return false;
  syncing=(async()=>{
    try{
      while(pending){
        const snapshot=JSON.stringify(state);
        const result=await api('/api/state',{method:'PUT',body:JSON.stringify({state:JSON.parse(snapshot),revision})});
        revision=result.revision;
        pending=JSON.stringify(state)!==snapshot;
        syncError='';sessionExpired=false;persistLocal();
      }
      return true;
    }catch(error){
      conflict=error.status===409;sessionExpired=error.status===401;
      syncError=error.status?error.message:'Нет связи с сервером. Изменения ожидают отправки.';
      persistLocal();return false;
    }finally{syncing=null;updateSyncStatus();}
  })();
  updateSyncStatus();return syncing;
}
function startLogin(){authEditor('login');}
function authEditor(mode='login'){
  if(authBusy)return;
  if(!loginAvailable)return toast('Сервер входа недоступен. Проверьте соединение и обновите страницу.');
  if(!persistLocal())return;
  const registering=mode==='register',legacy=mode==='credentials',creating=registering||legacy;
  const title=legacy?'Логин и пароль':registering?'Создать аккаунт':'Войти в аккаунт';
  openModal(`<form id="auth-form">${modalHead('КОМПАНЬОНЫ',title)}<label for="auth-username">Логин</label><input id="auth-username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="32" pattern="[A-Za-z0-9_]([A-Za-z0-9_.]|-){2,31}" value="${esc(account?.username||'')}" required>${creating?'<p class="note">3–32 символа: латиница, цифры, _, - или . Регистр не имеет значения.</p>':''}<label for="auth-password">Пароль</label><input id="auth-password" name="password" type="password" autocomplete="${creating?'new-password':'current-password'}" ${creating?'minlength="6"':''} required>${creating?'<p class="note">Не менее 6 символов. Можно использовать пробелы и любые буквы.</p><label for="auth-confirm">Повторите пароль</label><input id="auth-confirm" name="confirm" type="password" autocomplete="new-password" minlength="6" required>':''}<p class="auth-error" id="auth-error" role="alert" hidden></p>${legacy?'<p class="note">Логин и пароль будут привязаны к этому аккаунту. Все коллекции и настройки сохранятся.</p>':''}<div class="form-actions"><button class="primary-btn full" type="submit">${registering?'Создать аккаунт':legacy?'Сохранить':'Войти'}</button></div>${!legacy?`<button class="text-btn full auth-switch" type="button" data-action="${registering?'login':'register'}">${registering?'Уже есть аккаунт? Войти':'Нет аккаунта? Зарегистрироваться'}</button>`:''}</form>`);
  const form=modal.querySelector('form');
  form.onsubmit=async event=>{
    event.preventDefault();if(authBusy)return;
    const username=form.elements.namedItem('username').value.trim(),password=form.elements.namedItem('password').value;
    const errorEl=form.querySelector('#auth-error');errorEl.hidden=true;
    if(creating&&password!==form.elements.namedItem('confirm').value){errorEl.textContent='Пароли не совпадают';errorEl.hidden=false;return;}
    authBusy=true;app.inert=true;form.querySelectorAll('button').forEach(button=>button.disabled=true);
    try{
      // Refresh CSRF for both expired sessions and forms open in another tab.
      const session=await api('/api/session');
      const result=await api(legacy?'/api/account/credentials':registering?'/api/register':'/api/login',{method:'POST',headers:{'X-CSRF-Token':session.csrf||''},body:JSON.stringify({username,password})});
      authBusy=false;closeModal();
      if(legacy){account=result.user;csrf=result.csrf;render();toast('Логин и пароль сохранены');}
      else{await bootstrap();if(account)toast(registering?'Аккаунт создан':'Вы вошли в аккаунт');}
    }catch(error){errorEl.textContent=error.message;errorEl.hidden=false;}
    finally{authBusy=false;app.inert=false;form.querySelectorAll('button').forEach(button=>button.disabled=false);}
  };
}
async function logout(){
  if(leavingAccount)return;
  leavingAccount=true;app.inert=true;
  try{
    if(!await flushSync())return toast('Сначала сохраните правки в аккаунте или экспортируйте их и загрузите версию с сервера.');
    try{await api('/api/logout',{method:'POST'});}catch(error){if(error.status!==401)throw error;}
    // Account drafts never become guest data or another account’s initial state.
    try{localStorage.removeItem(KEY);}catch{}
    account=null;csrf=null;sessionExpired=false;KEY=GUEST_KEY;pending=false;conflict=false;syncError='';
    state=guestState();selected=activeCollection().selected;closeModal();render();
  }catch(error){toast(error.message);}
  finally{leavingAccount=false;app.inert=false;}
}
async function reloadAccount(){
  if(!confirm('Загрузить версию с сервера? Несохранённые правки будут заменены. Перед этим их можно экспортировать в JSON.'))return;
  try{
    if(syncing)await syncing;
    const remote=await api('/api/state');state=prepareState(remote.state);revision=remote.revision;
    selected=activeCollection().selected;pending=false;conflict=false;syncError='';persistLocal();closeModal();render();
  }catch(error){toast(error.message);}
}
async function bootstrap(){
  clearTimeout(syncTimer);if(syncing)await syncing;
  account=null;csrf=null;KEY=GUEST_KEY;revision=0;pending=false;conflict=false;syncError='';sessionExpired=false;loginAvailable=false;
  app.innerHTML='<div class="app-shell"><div class="empty">Загружаем коллекции…</div></div>';
  try{
    const session=await api('/api/session');account=session.user;csrf=session.csrf;loginAvailable=session.loginAvailable;
    if(account){
      KEY=`pet-book-v4:user:${account.id}`;
      const cached=readLocal(KEY),remote=await api('/api/state');
      revision=remote.revision;
      if(cached?.pending&&JSON.stringify(cached.state)!==JSON.stringify(remote.state)){
        state=prepareState(cached.state);pending=true;revision=cached.revision;
        if(revision!==remote.revision){conflict=true;syncError='Есть несохранённые правки; данные на сервере изменились. Экспортируйте правки перед загрузкой.';}
      }else state=prepareState(remote.state);
    }else state=guestState();
  }catch{
    // Do not display another user's cached account when identity cannot be verified.
    if(account){app.innerHTML='<div class="app-shell"><div class="empty">Не удалось загрузить аккаунт. Проверьте соединение и обновите страницу.</div></div>';return;}
    state=guestState();syncError='';
  }
  selected=activeCollection().selected;persistLocal();render();
  if(account&&pending&&!conflict)flushSync();
  recoverSourceNotes(current());
}
window.addEventListener('online',()=>{if(account&&pending)flushSync();});
window.addEventListener('beforeunload',event=>{if(account&&pending&&!storageAvailable){event.preventDefault();event.returnValue='';}});
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden'&&account&&pending&&!sessionExpired)flushSync();});
const notesRecoveryInFlight = new Set();
async function recoverSourceNotes(creature){
  if(!creature||creature.sourceNotesChecked||creature.battleFamiliar?.active||notesRecoveryInFlight.has(creature.id)||typeof fetch!=='function')return;
  let host;
  try {host=new URL(creature.source).hostname;} catch {return;}
  if(!['dnd.su','www.dnd.su','next.dnd.su','5e14.dnd.su'].includes(host))return;
  const metricLabels=new Set((creature.metrics||[]).filter(metric=>metric.value&&!metric.formula).map(metric=>metric.label.trim().toLocaleLowerCase()));
  if(!metricLabels.size)return;
  const owner=state,collection=activeCollection();
  notesRecoveryInFlight.add(creature.id);
  try {
    const response=await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:creature.source})});
    if(!response.ok)return;
    const parsed=await response.json();
    if(leavingAccount||state!==owner||!collection.creatures.includes(creature))return;
    const notes=(parsed.sections||[]).filter(section=>section.kind==='info'&&section.title==='Сведения').flatMap(section=>section.items||[]).filter(row=>metricLabels.has(row.label.trim().toLocaleLowerCase()));
    let info=creature.sections.find(section=>section.kind==='info'&&section.title==='Сведения');
    let changed=false;
    for(const note of notes){
      if(info?.items.some(row=>row.label.trim().toLocaleLowerCase()===note.label.trim().toLocaleLowerCase()))continue;
      if(!info){info={id:uid(),title:'Сведения',kind:'info',items:[]};creature.sections.push(info);}
      info.items.push({label:note.label,value:note.value});changed=true;
    }
    creature.sourceNotesChecked=true;
    save();
    if(changed)render();
  }catch{}finally{notesRecoveryInFlight.delete(creature.id);}
}
function current(){return state.creatures.find(x=>x.id===selected);}
function section(id){return current()?.sections.find(x=>x.id===id);}
function profileVariables(){
  const p=state.profile, level=Number(p.level)||1, slot=Number(p.spellLevel)||1;
  const variables={LEVEL:level,SLOT:slot,LVL:slot,PROF:2+Math.floor((level-1)/4)};
  for(const [key] of ABILITIES){const score=Number(p.abilities?.[key]??10);variables[`${key}_SCORE`]=score;variables[key]=Math.floor((score-10)/2);}
  variables.CHAR=variables.PROF+variables[ABILITIES.some(([key])=>key===p.spellAbility)?p.spellAbility:'CHA'];
  return variables;
}
function variablesFor(creature,extra={}){
  const custom=creature.variables||{};
  const vars={...profileVariables(),...custom};
  if(Object.hasOwn(custom,'SLOT')&&!Object.hasOwn(custom,'LVL'))vars.LVL=Number(custom.SLOT);
  if(Object.hasOwn(custom,'LVL')&&!Object.hasOwn(custom,'SLOT'))vars.SLOT=Number(custom.LVL);
  for(const choice of creature.choices||[])for(const option of choice.options||[])vars[option.key]=choice.selected===option.key?1:0;
  for(const section of creature.sections||[])if(section.kind==='stats')for(const row of section.items){
    const key=ABILITIES.find(([,label])=>label===row.label)?.[0];
    if(!key)continue;
    try {const score=PetBookFormula.calculate(row.scoreFormula??String(row.score??10),vars).total;vars[`F_${key}_SCORE`]=score;vars[`F_${key}`]=Math.floor((score-10)/2);}catch{}
  }
  const perceptionSkill=(creature.sections||[]).filter(s=>s.kind==='stats').flatMap(s=>s.skills||[]).find(skill=>String(skill.label||'').trim().toLocaleLowerCase()==='восприятие');
  let perceptionBonus=Number.isFinite(Number(creature.perceptionBonus))&&creature.perceptionBonus!==null?Number(creature.perceptionBonus):null;
  if(perceptionBonus===null&&perceptionSkill){try{perceptionBonus=PetBookFormula.calculate(perceptionSkill.bonusFormula??String(perceptionSkill.bonus??0),vars).total;}catch{}}
  vars.PERCEPTION_BONUS=perceptionBonus!==null?perceptionBonus:vars.F_WIS;
  return {...vars,...extra};
}
function perceptionValue(c){const p=c.perception||{};if(p.formula){try{return String(PetBookFormula.calculate(p.formula,variablesFor(c)).total);}catch{return '—';}}return p.value!==undefined&&p.value!==''?String(p.value):'—';}
function speedValue(entry,c){if(entry.onlyVariable&&variablesFor(c)[entry.onlyVariable]!==1)return null;if(entry.formula){try{return String(PetBookFormula.calculate(entry.formula,variablesFor(c)).total);}catch{return '—';}}return entry.value===undefined||entry.value===''?null:String(entry.value);}
function metricValue(metric,creature){
  if(!metric.formula)return metric.value||'—';
  if((creature.choices||[]).some(choice=>!choice.selected&&(choice.options||[]).some(option=>metric.formula.includes(`[${option.key}]`))))return '—';
  try {const value=PetBookFormula.calculate(metric.formula,variablesFor(creature)).total;return metric.signed?signed(value):String(value);}catch{return '⚠';}
}
function isHpMetric(metric){return /^(хиты|хп|hp|hit points)$/i.test(String(metric.label||'').trim());}
function maxHp(creature){const metric=(creature.metrics||[]).find(isHpMetric);if(!metric)return null;const value=Number(metricValue(metric,creature));return Number.isInteger(value)&&value>=0?value:null;}
function currentHp(creature){const maximum=maxHp(creature);if(maximum===null)return null;return Number.isInteger(creature.hpCurrent)?Math.max(0,Math.min(maximum,creature.hpCurrent)):maximum;}
function displayMetric(metric,creature){if(isHpMetric(metric)&&maxHp(creature)!==null){const temp=Math.max(0,Number(creature.hpTemp)||0);return temp>0?`${currentHp(creature)} / ${maxHp(creature)} (+${temp})`:`${currentHp(creature)} / ${maxHp(creature)}`;}return metricValue(metric,creature);}
const DICE_TEXT=/(?<![\p{L}\d])(?:\d+\s*[кКdD]\s*\d+|[кКdD]\d+)(?:\s*[+−-]\s*(?:\d+\s*[кКdD]\s*\d+|[кКdD]\d+|\d+))*(?![\p{L}\d])/gu;
function diceFormula(text){return text.replace(/[кКdD]/g,'d').replace(/−/g,'-').replace(/\s+/g,'').replace(/(^|[+-])d(?=\d)/g,(_,sign)=>`${sign}1d`);}
function renderDicePart(value){let output='',at=0;for(const match of value.matchAll(DICE_TEXT)){output+=esc(value.slice(at,match.index));const display=match[0].replace(/(\d)\s*[кКdD]\s*/g,'$1к').replace(/[кКdD]\s*/g,'к'),formula=diceFormula(match[0]);try{rollFormula(formula,{},false);output+=`<button class="inline-dice" type="button" data-action="roll-inline" data-formula="${esc(formula)}" aria-label="Бросить ${esc(display)}">🎲 ${esc(display)}</button>`;}catch{output+=esc(display);}at=match.index+match[0].length;}return output+esc(value.slice(at));}
function renderDescription(value){return String(value??'').split(/(\*[^*\n]+\*)/g).map(part=>part.startsWith('*')&&part.endsWith('*')?`<em>${renderDicePart(part.slice(1,-1))}</em>`:renderDicePart(part)).join('');}
function infoValue(row,creature){if(!row.formula)return row.value||'';try{return `${PetBookFormula.calculate(row.formula,variablesFor(creature)).total}${row.suffix||''}`;}catch{return '⚠';}}
function statValues(row,creature){
  try {const vars=variablesFor(creature),score=PetBookFormula.calculate(row.scoreFormula??String(row.score??10),vars).total;
    const mod=Math.floor((score-10)/2);
    const save=PetBookFormula.calculate(row.saveFormula??String(row.save??'[MOD]'),{...vars,SCORE:score,MOD:mod}).total;
    return {score,mod,save};}catch{return {score:'⚠',mod:'?',save:'?'};}
}
function skillBonus(skill,creature){try{return PetBookFormula.calculate(skill.bonusFormula??String(skill.bonus??0),variablesFor(creature)).total;}catch{return '?';}}
function familiarVar(label){const key=ABILITIES.find(([,name])=>name===label)?.[0];return key?`[F_${key}]`:'';}
function toast(message){const el=document.querySelector('#toast');el.textContent=message;el.classList.remove('result-toast');el.classList.add('show');clearTimeout(toast.timer);toast.timer=setTimeout(()=>el.classList.remove('show'),3000);}
function openModal(html,kind=''){modal.className=kind;modalContent.innerHTML=html;if(!modal.open)modal.showModal();}
function closeModal(){if(authBusy)return;modal.close();modal.className='';modalContent.innerHTML='';}
function modalHead(kicker,title){return `<div class="modal-head"><div><div class="eyebrow">${esc(kicker)}</div><h2>${esc(title)}</h2></div><button class="icon-btn" type="button" data-action="close" aria-label="Закрыть">×</button></div>`;}
function render(){const c=current();app.innerHTML=`<div class="app-shell">${c?renderCreature(c):renderLibrary()}</div>`;}
function renderAccountAvatar(){
  const initials=String(account.name||'Игрок').trim().split(/\s+/).slice(0,2).map(part=>Array.from(part)[0]||'').join('').toLocaleUpperCase();
  const url=safeHref(account.avatarUrl);
  return `<span class="account-avatar" aria-hidden="true"><span>${esc(initials)}</span>${url?`<img src="${esc(url)}" alt="" width="44" height="44" referrerpolicy="no-referrer" decoding="async">`:''}</span>`;
}
function renderAccount(){
  return `<div class="account-panel">${account?renderAccountAvatar():''}<div><span class="eyebrow">${account?'ВАШ АККАУНТ':'ГОСТЕВОЙ РЕЖИМ'}</span><strong>${esc(account?.name||'Сохраните своих компаньонов')}</strong><small>${account?'Настройки и коллекции доступны на ваших устройствах':'Создайте аккаунт, чтобы сохранять коллекции на сервере'}</small></div>${account?'<button class="soft-btn" data-action="logout">Выйти</button>':`<div class="account-auth-actions"><button class="primary-btn" data-action="login" ${loginAvailable?'':'disabled'}>Войти</button><button class="soft-btn" data-action="register" ${loginAvailable?'':'disabled'}>Создать аккаунт</button></div>`}</div>${account&&!account.username?'<div class="legacy-credentials"><button class="text-btn" data-action="set-credentials">Задать логин и пароль для этого аккаунта</button></div>':''}${!account&&!loginAvailable?'<p class="storage-note">Сервер входа недоступен. Проверьте соединение и обновите страницу.</p>':''}`;
}
function renderLibrary(){
  const p=state.profile,v=profileVariables(),collection=activeCollection();
  const guest=account?guestState():null;
  const canTransfer=guest&&(guest.collections.some(c=>c.creatures.length)||JSON.stringify(guest.profile)!==JSON.stringify(defaultProfile()))&&!(state.importedDevices||[]).includes(guest.deviceId);
  return `<header class="topbar"><strong>Компаньоны</strong><button class="soft-btn" data-action="collections">Коллекции · ${state.collections.length}</button></header>
    ${renderAccount()}
    <div class="library-head"><div class="eyebrow">ВАША КОЛЛЕКЦИЯ</div><div class="collection-heading"><h1>${esc(collection.name)}</h1><button class="text-btn" data-action="edit-collection" aria-label="Настроить коллекцию">✎</button></div><p>${state.creatures.length} существ · Фамильяры и существа всегда под рукой.</p></div>
    <div class="profile-wrap"><button class="profile-card" data-action="edit-profile"><span><span class="eyebrow">ВАШ ПЕРСОНАЖ</span><strong>${esc(p.name||'Мой персонаж')}</strong><small>Уровень ${esc(p.level)} · Ячейка ${esc(p.spellLevel)} · Атака заклинанием ${signed(v.CHAR)}</small></span><span class="chev">✎</span></button></div>
    <p class="storage-note" data-sync-status role="status">${esc(syncStatus())}</p>
    ${account?`<div class="sync-actions"><button class="text-btn" data-action="login" data-reauth ${sessionExpired?'':'hidden'}>Войти заново</button><button class="text-btn" data-action="retry-sync" ${syncError?'':'hidden'}>Повторить сохранение</button><button class="text-btn" data-action="reload-account" ${conflict?'':'hidden'}>Загрузить с сервера</button></div>`:''}
    ${canTransfer?'<div class="transfer-panel"><p>На этом устройстве есть локальные данные.</p><div class="transfer-actions"><button class="soft-btn" data-action="transfer-guest">Перенести в аккаунт</button><button class="text-btn" data-action="dismiss-transfer">Не переносить</button></div></div>':''}
    <input class="search" id="search" placeholder="Поиск по названию" aria-label="Поиск по названию"><div class="library-list" id="library-list">${renderList('')}</div><div class="library-actions"><button class="primary-btn full" data-action="new-creature">＋ Новое существо</button><button class="soft-btn" data-action="import-url">↗ Импорт с сайта</button><button class="soft-btn" data-action="import-json">⇧ Импорт JSON</button></div><div class="file-actions"><button class="text-btn" data-action="export-json">Экспорт всех коллекций</button><button class="text-btn" data-action="export-current">Экспорт этой коллекции</button></div>`;
}
function showCollections(){
  const canDelete=state.collections.length>1;
  openModal(`${modalHead('КОМПАНЬОНЫ','Ваши коллекции')}<div class="collection-list">${state.collections.map(c=>`<div class="collection-row"><button class="creature-card" data-action="switch-collection" data-id="${esc(c.id)}" ${c.id===state.activeCollection?'aria-current="true"':''}><span class="sigil">${c.id===state.activeCollection?'✓':'◇'}</span><span><strong>${esc(c.name)}</strong><small>${c.creatures.length} существ</small></span><span class="chev">›</span></button>${canDelete?`<button class="danger-btn collection-delete" type="button" data-action="delete-collection" data-id="${esc(c.id)}" aria-label="Удалить коллекцию «${esc(c.name)}»" title="Удалить коллекцию">×</button>`:''}</div>`).join('')}</div><button class="primary-btn full" data-action="new-collection">＋ Создать коллекцию</button>`);
}
function switchCollection(id){
  if(!state.collections.some(c=>c.id===id))return;
  activeCollection().selected=selected;state.activeCollection=id;selected=activeCollection().selected;
  save();closeModal();render();recoverSourceNotes(current());
}
function collectionEditor(isNew=false){
  const collection=activeCollection();
  openModal(`<form>${modalHead('КОЛЛЕКЦИИ',isNew?'Новая коллекция':'Настройки коллекции')}${field('name','Название',isNew?'':collection.name)}<div class="form-actions"><button class="primary-btn" type="submit">${isNew?'Создать':'Сохранить'}</button>${!isNew&&state.collections.length>1?'<button class="danger-btn" type="button" data-action="delete-collection">Удалить коллекцию</button>':''}</div></form>`);
  modal.querySelector('form').onsubmit=e=>{
    e.preventDefault();const name=e.target.elements.namedItem('name').value.trim();
    if(!name||name.length>100)return toast('Название: от 1 до 100 символов');
    if(isNew){
      if(state.collections.length>=200)return toast('Можно создать не более 200 коллекций');
      activeCollection().selected=selected;const collection={id:uid(),name,creatures:[],selected:null};
      state.collections.push(collection);state.activeCollection=collection.id;selected=null;
    }else collection.name=name;
    save();closeModal();render();
  };
}
function deleteCollection(id=null){
  const collection=id?state.collections.find(c=>c.id===id):activeCollection();
  if(!collection||state.collections.length<2)return;
  if(!confirm(`Удалить коллекцию «${collection.name}» и всех её существ? Это действие нельзя отменить.`))return;
  const deletingActive=collection.id===state.activeCollection;
  state.collections=state.collections.filter(c=>c.id!==collection.id);
  if(deletingActive){state.activeCollection=state.collections[0].id;selected=activeCollection().selected;}
  save();
  if(id){showCollections();render();}else{closeModal();render();}
}
function dismissTransfer(){
  if(!account)return;
  const guest=guestState();
  if((state.importedDevices||[]).includes(guest.deviceId))return;
  state.importedDevices=[...(state.importedDevices||[]),guest.deviceId];
  save();render();
}
function transferGuest(){
  if(!account)return;
  const guest=guestState();
  if((state.importedDevices||[]).includes(guest.deviceId))return;
  if(!confirm('Добавить локальные коллекции в аккаунт и использовать профиль персонажа с этого устройства? Существующие коллекции аккаунта сохранятся.'))return;
  if(state.collections.length+guest.collections.length>200)return toast('Слишком много коллекций');
  const transferred=guest.collections.map(c=>({...c,id:uid()}));state.collections.push(...transferred);
  state.profile=guest.profile;state.importedDevices=[...(state.importedDevices||[]),guest.deviceId];
  state.activeCollection=transferred[0].id;selected=activeCollection().selected;save();render();toast('Локальные данные добавлены в аккаунт');
}
function renderList(query){const matches=state.creatures.filter(c=>(c.name+' '+c.subtitle).toLocaleLowerCase().includes(query.toLocaleLowerCase()));return matches.map(c=>`<button class="creature-card" data-action="open" data-id="${esc(c.id)}"><span class="sigil">◇</span><span><strong>${esc(c.name)}</strong><small>${esc(c.subtitle || c.type || 'Существо')}</small></span><span class="chev">›</span></button>`).join('') || `<div class="empty">${state.creatures.length?'Существа не найдены':'В этой коллекции пока нет существ. Создайте карточку или импортируйте её.'}</div>`;}
function profileEditor(){const p=state.profile;openModal(`<form id="profile-form">${modalHead('КОМПАНЬОНЫ','Ваш персонаж')}${field('name','Имя',p.name)}<div class="form-grid"><div>${field('level','Уровень персонажа',p.level,'number')}</div><div>${field('spellLevel','Уровень ячейки',p.spellLevel,'number')}</div></div><label for="spellAbility">Заклинательная характеристика</label><select id="spellAbility" name="spellAbility">${ABILITIES.map(([key,label])=>`<option value="${key}" ${p.spellAbility===key?'selected':''}>${label}</option>`).join('')}</select><p class="note">Бонус владения рассчитывается по уровню; [CHAR] — бонус атаки заклинанием, [CHA] — модификатор Харизмы.</p><h3 class="serif">Характеристики</h3><div class="form-grid">${ABILITIES.map(([key,label])=>`<div>${field(key,`${label} · [${key}]`,p.abilities?.[key]??10,'number')}</div>`).join('')}</div><div class="form-actions"><button class="primary-btn" type="submit">Сохранить</button></div></form>`);modal.querySelector('form').onsubmit=e=>{e.preventDefault();const d=formData(e.target),level=Number(d.level),spellLevel=Number(d.spellLevel);if(!Number.isInteger(level)||level<1||level>20||!Number.isInteger(spellLevel)||spellLevel<1||spellLevel>9)return toast('Уровень персонажа: 1–20; ячейки: 1–9');const abilities={};for(const [key] of ABILITIES){const value=Number(d[key]);if(!Number.isInteger(value)||value<1||value>30)return toast('Характеристики должны быть от 1 до 30');abilities[key]=value;}state.profile={name:d.name.trim()||'Мой персонаж',level,spellLevel,spellAbility:d.spellAbility,abilities};save();closeModal();render();};}
function renderChoices(creature){
  const vars=creature.variables||{};
  const slotRow=Object.hasOwn(vars,'SLOT')?`<div class="choice-row"><label for="var-SLOT">Ячейка заклинания</label><select class="var-select" id="var-SLOT" data-var="SLOT">${[1,2,3,4,5,6,7,8,9].map(n=>`<option value="${n}" ${Number(vars.SLOT)===n?'selected':''}>${n} уровень</option>`).join('')}</select></div>`:'';
  return `<div class="choice-area">${slotRow}${(creature.choices||[]).map(choice=>`<div class="choice-row"><label for="choice-${esc(choice.id)}">${esc(choice.name)}</label><select class="choice-select" id="choice-${esc(choice.id)}" data-choice="${esc(choice.id)}"><option value="" ${!choice.selected?'selected':''}>Выберите</option>${choice.options.map(option=>`<option value="${esc(option.key)}" ${choice.selected===option.key?'selected':''}>${esc(option.label)}</option>`).join('')}</select><button class="text-btn" data-action="edit-choice" data-choice="${esc(choice.id)}" aria-label="Настроить параметр">✎</button></div>`).join('')}<button class="text-btn" data-action="add-choice">＋ Параметр</button></div>`;
}
const DAMAGE_ICONS=[[/кислот/i,'acid'],[/дробящ/i,'bludgeoning'],[/холод/i,'cold'],[/огн|огонь/i,'fire'],[/силов/i,'force'],[/электр|молни/i,'lightning'],[/некрот/i,'necrotic'],[/колющ/i,'piercing'],[/яд|отрав/i,'poison'],[/психичес/i,'psychic'],[/излучен/i,'radiant'],[/рубящ/i,'slashing'],[/звук|гром/i,'thunder']];
const CONDITION_ICONS=[[/бессознател/i,'unconscious'],[/испуган/i,'frightened'],[/истощ/i,'exhaustion'],[/невидим/i,'invisible'],[/недееспособ/i,'incapacitated'],[/оглох/i,'deafened'],[/окамен/i,'petrified'],[/опрокинут/i,'prone'],[/опутан/i,'restrained'],[/ослепл/i,'blinded'],[/отравлен/i,'poisoned'],[/очарован/i,'charmed'],[/ошеломл/i,'stunned'],[/парализ/i,'paralyzed'],[/схвачен/i,'grappled']];
function defenseIcon(label){const condition=CONDITION_ICONS.find(([pattern])=>pattern.test(label));if(condition)return `condition-${condition[1]}`;return DAMAGE_ICONS.find(([pattern])=>pattern.test(label))?.[1]||'shield';}
function iconTile(icon,label,value='',note=''){return `<button class="icon-tile" type="button" data-action="toggle-icon" aria-expanded="false" aria-label="${esc(label)}${value?' '+esc(value):''}${note?' · '+esc(note):''}"><svg aria-hidden="true"><use href="/icons.svg#${icon}"></use></svg>${value?`<strong>${esc(value)}</strong>`:''}<span class="icon-caption">${esc(label)}${note?`<small>${esc(note)}</small>`:''}</span></button>`;}
function renderAuxiliaryMetrics(c){
  const speeds=SPEED_MODES.map(([key,label,icon])=>{const entry=c.speeds?.[key],value=entry&&speedValue(entry,c);return value===null||value===undefined?'':iconTile(icon,label,`${value} фт.`,entry.note||'');}).join('');
  return `<div class="aux-metrics panel"><div class="icon-grid">${speeds}</div><button class="aux-edit" type="button" data-action="edit-speeds" aria-label="Изменить скорость" title="Изменить скорость">✎</button></div>`;
}
function renderQuickInfo(c){
  const groups=[['damageImmunities','Иммунитет к урону'],['conditionImmunities','Иммунитет к состояниям'],['resistances','Сопротивление урону'],['vulnerabilities','Уязвимости']].filter(([key])=>(c.defenses?.[key]||[]).length>0);
  return `<div class="quick-info"><div class="quick-head"><h2>Защита</h2><button class="text-btn" data-action="edit-defenses">✎ Изменить</button></div>${groups.length?`<div class="defense-grid">${groups.map(([key,title])=>`<div class="defense-panel panel"><h3>${title}</h3><div class="icon-grid">${c.defenses[key].map(item=>iconTile(defenseIcon(item),item)).join('')}</div></div>`).join('')}</div>`:''}</div>`;
}

function renderCreature(c){return `<header class="topbar"><button class="icon-btn" data-action="library" aria-label="К списку">‹</button><strong>${esc(activeCollection().name)}</strong><button class="soft-btn" data-action="new-section">＋ Раздел</button><button class="icon-btn" data-action="more" aria-label="Настройки карточки">⋯</button></header><p class="storage-note" data-sync-status role="status">${esc(syncStatus())}</p><div class="hero"><div class="hero-actions"><button class="soft-btn" data-action="edit-creature">✎ Изменить</button>${safeHref(c.source)?`<a class="text-btn" href="${esc(safeHref(c.source))}" target="_blank" rel="noopener noreferrer">↗ Источник</a>`:''}${c.battleFamiliar?.active?'<span class="tag">⚔ Боевой фамильяр</span>':''}</div><div class="hero-inner"><div class="eyebrow">${esc(c.type||'Существо')}</div><h1>${esc(c.name)}</h1>${c.subtitle?`<p class="latin">${esc(c.subtitle)}</p>`:''}<p class="summary">${renderDescription(c.summary)}</p></div><svg class="hero-mark" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M32 2 58 18v29L32 62 6 47V18zM32 2 18 29l14 33 14-33L32 2ZM6 18l12 11L6 47m52-29L46 29l12 18M18 29h28"/></svg></div><main class="content">${renderChoices(c)}<section class="section"><div class="section-heading"><h2>Боевые показатели</h2><button class="text-btn" data-action="edit-metrics">＋ Показатель</button></div><div class="metrics"><button class="panel metric metric-perception" data-action="edit-perception" aria-label="Пассивное восприятие ${esc(perceptionValue(c))}. Изменить значение"><svg aria-hidden="true"><use href="/icons.svg#eye"></use></svg><small>Восприятие</small><strong>${esc(perceptionValue(c))}</strong></button>${c.metrics.map((m,i)=>`<button class="panel metric" data-action="${isHpMetric(m)?'open-hp':'edit-metric'}" data-index="${i}" aria-label="${isHpMetric(m)?'Изменить хиты':'Формула: '+esc(m.label)}"><span class="symbol">${esc(m.icon||'◇')}</span><small>${esc(m.label)}</small><strong>${esc(displayMetric(m,c))}</strong></button>`).join('')}</div>${renderAuxiliaryMetrics(c)}</section>${renderQuickInfo(c)}${c.sections.map((s,i)=>renderSection(s,i)).join('')}<button class="soft-btn full add-section" data-action="new-section">＋ Добавить раздел</button></main>`;}
function renderSection(s,index){
  let body='';
  if(s.kind==='cards')body=s.items.filter(item=>!item.onlyVariable||variablesFor(current())[item.onlyVariable]===1).map(item=>{
    const maximum=Number(item.usesMax)||0,remaining=Math.max(0,Math.min(maximum,Number(item.usesRemaining??maximum)));
    return `<article class="ability"><div class="ability-top"><h3>${esc(item.title)}</h3>${item.tag?`<span class="tag">${esc(item.tag)}</span>`:''}${maximum?`<button class="use-count" data-action="use-ability" data-section="${esc(s.id)}" data-item="${esc(item.id)}" ${remaining===0?'disabled':''} aria-label="Использовать ${esc(item.title)}: осталось ${remaining} из ${maximum}">− ${remaining}/${maximum}</button><button class="use-reset" data-action="reset-ability" data-section="${esc(s.id)}" data-item="${esc(item.id)}" aria-label="Восстановить использования ${esc(item.title)}">↺</button>`:''}<button class="text-btn" data-action="edit-card" data-section="${esc(s.id)}" data-item="${esc(item.id)}">✎ Изменить</button></div>${item.meta?`<p class="meta">${renderDescription(item.meta)}</p>`:''}<p>${renderDescription(item.description)}</p>${item.rolls?.length?`<div class="rolls">${item.rolls.map((r,j)=>`<button class="roll-btn" data-action="roll" data-section="${esc(s.id)}" data-item="${esc(item.id)}" data-roll="${j}"><span>♧ ${esc(r.label)}</span></button>`).join('')}</div>`:''}${item.note?`<p class="note">${renderDescription(item.note)}</p>`:''}</article>`;
  }).join('')||'<div class="empty">Пока нет способностей</div>';
  if(s.kind==='info')body=`<div class="panel info">${s.items.map((row,j)=>row.onlyVariable&&variablesFor(current())[row.onlyVariable]!==1?'':`<div class="info-entry"><button class="info-entry-edit" data-action="edit-info" data-section="${esc(s.id)}" data-index="${j}" aria-label="Изменить значение и формулу: ${esc(row.label)}"><strong>${esc(row.label)}</strong><span aria-hidden="true">✎</span></button><span class="info-value">${renderDescription(infoValue(row,current()))}</span></div>`).join('')||'<div class="empty">Пока нет сведений</div>'}</div>`;
  if(s.kind==='stats'){
    const skills=s.skills||[];
    const skillsHtml=skills.length
      ?`<div class="skills-block"><div class="skills-head"><h3>Навыки</h3><button class="text-btn" data-action="add-skill" data-section="${esc(s.id)}">＋ Навык</button></div><div class="skills-list">${skills.map((skill,j)=>{const bonus=skillBonus(skill,current()),valid=Number.isInteger(bonus);return `<div class="skill-chip"><button class="skill-roll" data-action="roll-skill" data-section="${esc(s.id)}" data-index="${j}" aria-label="Проверка навыка ${esc(skill.label)}: ${valid?signed(bonus):'недоступна'}" ${valid?'':'disabled'}><span>${esc(skill.label)}${skill.note?` <small>(${esc(skill.note)})</small>`:''}</span><b>${valid?signed(bonus):'?'}</b></button><button class="skill-edit" data-action="edit-skill" data-section="${esc(s.id)}" data-index="${j}" aria-label="Изменить навык ${esc(skill.label)}">✎</button></div>`;}).join('')}</div></div>`
      :`<div class="skills-empty-action"><button class="text-btn" data-action="add-skill" data-section="${esc(s.id)}">＋ Навык</button></div>`;
    body=`${s.items.length?`<div class="stats-grid">${s.items.map((row,j)=>{const v=statValues(row,current()),checkValid=Number.isInteger(v.mod),saveValid=Number.isInteger(v.save);return `<div class="stat-card"><button class="stat-score" data-action="edit-stat" data-section="${esc(s.id)}" data-index="${j}" aria-label="Изменить характеристику ${esc(row.label)}"><div class="stat-main"><span>${esc(row.label)} <em>${esc(familiarVar(row.label))}</em></span><strong>${esc(v.score)}</strong></div></button><div class="stat-sub"><button class="stat-roll" data-action="roll-stat-check" data-section="${esc(s.id)}" data-index="${j}" aria-label="Проверка ${esc(row.label)}: ${checkValid?signed(v.mod):'недоступна'}" ${checkValid?'':'disabled'}><small>Пров.<br><b>${checkValid?signed(v.mod):'?'}</b></small></button><button class="stat-roll" data-action="roll-stat-save" data-section="${esc(s.id)}" data-index="${j}" aria-label="Спасбросок ${esc(row.label)}: ${saveValid?signed(v.save):'недоступен'}" ${saveValid?'':'disabled'}><small>Спас.<br><b>${saveValid?signed(v.save):'?'}</b></small></button></div></div>`;}).join('')}</div>`:''}${skillsHtml}`;
  }
  return `<section class="section"><div class="section-heading"><svg class="section-icon" aria-hidden="true"><use href="/icons.svg#${sectionIcon(s)}"></use></svg><h2>${esc(s.title)}</h2><button class="move-btn" data-action="move-section-inline" data-section="${esc(s.id)}" data-direction="-1" ${index===0?'disabled':''} aria-label="Переместить раздел выше">↑</button><button class="move-btn" data-action="move-section-inline" data-section="${esc(s.id)}" data-direction="1" ${index===current().sections.length-1?'disabled':''} aria-label="Переместить раздел ниже">↓</button><button class="text-btn" data-action="edit-section" data-section="${esc(s.id)}" aria-label="Настроить раздел">◇</button><button class="text-btn" data-action="add-item" data-section="${esc(s.id)}">＋ ${s.kind==='cards'?'Способность':s.kind==='info'?'Строка':'Характеристика'}</button></div>${body}</section>`;
}
function sectionIcon(s){const name=s.title.toLocaleLowerCase();return name.includes('скорост')?'wing':name.includes('действ')?'sword':name.includes('особен')?'spark':s.kind==='stats'?'diamond':'book';}
function signed(x){return Number(x)>=0?'+'+Number(x):String(x);}
function field(name,label,value='',type='text'){return `<label for="${name}">${esc(label)}</label><input id="${name}" name="${name}" type="${type}" value="${esc(value)}">`;}
function textArea(name,label,value=''){return `<label for="${name}">${esc(label)}</label><textarea id="${name}" name="${name}">${esc(value)}</textarea>`;}
function formData(form){return Object.fromEntries(new FormData(form));}
function creatureEditor(newOne=false){const c=newOne?{name:'',subtitle:'',type:'Существо',summary:'',source:''}:current();openModal(`<form id="creature-form">${modalHead('КОМПАНЬОНЫ',newOne?'Новое существо':'Основные сведения')}${field('name','Название',c.name)}${field('subtitle','Название на другом языке',c.subtitle)}${field('type','Тип',c.type)}${textArea('summary','Краткое описание',c.summary)}${field('source','Ссылка на источник',c.source)}<div class="form-actions"><button class="primary-btn" type="submit">Сохранить</button>${!newOne?'<button class="danger-btn" type="button" data-action="delete-creature">Удалить</button>':''}</div></form>`);modal.querySelector('form').onsubmit=e=>{e.preventDefault();const data=formData(e.target);if(!data.name.trim())return toast('Укажите название');if(newOne){const c={id:uid(),...data,variables:{},choices:[],metrics:[],sections:[{id:uid(),title:'Действия',kind:'cards',items:[]},{id:uid(),title:'Сведения',kind:'info',items:[]}]};state.creatures.unshift(c);selected=c.id;}else Object.assign(current(),data);save();closeModal();render();};}
function choiceOptionRow(option={label:'',key:''}){return `<div class="field-row choice-option-row"><input class="option-label" aria-label="Название варианта" placeholder="Название" value="${esc(option.label)}"><input class="option-key" aria-label="Переменная варианта" placeholder="KEY" value="${esc(option.key)}"><button type="button" class="icon-btn" data-action="remove-row" aria-label="Удалить вариант">×</button></div>`;}
function choiceEditor(id=null){
  const c=current(),choice=id?c.choices.find(x=>x.id===id):null;
  openModal(`<form id="choice-form">${modalHead(c.name,choice?'Параметр карточки':'Новый параметр')}${field('name','Название параметра',choice?.name||'')}<p class="note">Добавьте варианты и имена переменных. Выбранный вариант даёт своей переменной значение 1, остальные — 0. Например, [OPTION_A].</p><div id="choice-options">${(choice?.options?.length?choice.options:[{},{ }]).map(choiceOptionRow).join('')}</div><button class="soft-btn full" type="button" data-action="add-choice-option">＋ Вариант</button><div class="form-actions"><button class="primary-btn" type="submit">Сохранить</button>${choice?'<button class="danger-btn" type="button" data-action="delete-choice">Удалить</button>':''}</div></form>`);
  modal.dataset.choice=id||'';
  modal.querySelector('form').onsubmit=e=>{e.preventDefault();const name=e.target.elements.namedItem('name').value.trim(),options=[];if(!name)return toast('Укажите название параметра');const reserved=new Set([...Object.keys(profileVariables()),...Object.keys(c.variables||{}),'SCORE','MOD',...ABILITIES.flatMap(([key])=>[`F_${key}`,`F_${key}_SCORE`]),...c.choices.filter(x=>x.id!==id).flatMap(x=>x.options.map(o=>o.key))]);for(const row of e.target.querySelectorAll('.choice-option-row')){const label=row.querySelector('.option-label').value.trim(),key=row.querySelector('.option-key').value.trim().toUpperCase();if(!label||!/^[A-Z][A-Z0-9_]*$/.test(key)||reserved.has(key)||options.some(o=>o.key===key))return toast('Проверьте названия и переменные вариантов');options.push({label,key});}if(options.length<2)return toast('Добавьте минимум два варианта');if(choice){choice.name=name;choice.options=options;if(!options.some(o=>o.key===choice.selected))choice.selected='';}else c.choices.push({id:uid(),name,selected:'',options});save();closeModal();render();};
}
function sectionEditor(id=null){const s=id?section(id):null;openModal(`<form id="section-form">${modalHead(current().name,s?'Настроить раздел':'Новый раздел')}${field('title','Название раздела',s?.title||'')}<label for="kind">Содержимое</label><select name="kind" id="kind"><option value="cards" ${s?.kind==='cards'?'selected':''}>Способности и броски</option><option value="info" ${s?.kind==='info'?'selected':''}>Сведения</option><option value="stats" ${s?.kind==='stats'?'selected':''}>Характеристики</option></select>${s?'<p class="note">При смене типа существующие элементы будут удалены.</p>':''}<div class="form-actions"><button class="primary-btn" type="submit">${s?'Сохранить':'Создать раздел'}</button>${s?'<button class="danger-btn" type="button" data-action="delete-section">Удалить</button>':''}</div>${s?'<div class="form-actions"><button class="soft-btn" type="button" data-action="move-section" data-direction="-1">↑ Выше</button><button class="soft-btn" type="button" data-action="move-section" data-direction="1">↓ Ниже</button></div>':''}</form>`);modal.dataset.section=id||'';modal.querySelector('form').onsubmit=e=>{e.preventDefault();const data=formData(e.target);if(!data.title.trim())return toast('Укажите название');if(s){s.title=data.title.trim();if(s.kind!==data.kind){s.kind=data.kind;s.items=[];delete s.skills;}}else current().sections.push({id:uid(),title:data.title.trim(),kind:data.kind,items:[]});save();closeModal();render();};}
function cardEditor(sectionId,itemId=null){
  const s=section(sectionId),item=itemId?s.items.find(x=>x.id===itemId):null,c=current();
  const rolls=item?.rolls?.length?item.rolls:[{label:'На попадание',formula:''}];
  const profileOnlyKeys=new Set(Object.keys(profileVariables()).filter(k=>k!=='SLOT'&&k!=='LVL'));
  const custom=Object.entries(c.variables||{}).filter(([key])=>!profileOnlyKeys.has(key));
  openModal(`<form id="card-form">${modalHead(c.name,item?'Редактор способности':'Новая способность')}${field('title','Название',item?.title)}${field('tag','Плашка / условие',item?.tag)}${field('usesMax','Использований в день',item?.usesMax??'','number')}${field('meta','Краткая строка',item?.meta)}${textArea('description','Описание',item?.description)}<label for="onlyVariable">Показывать при выборе</label><select name="onlyVariable" id="onlyVariable">${conditionOptions(item?.onlyVariable)}</select><div class="divider"></div><h3 class="serif">Формулы бросков</h3><p class="note">Пример: 1d20 + [CHAR]. [CHAR] — атака заклинанием, [SLOT] — уровень ячейки, [LEVEL] — уровень персонажа. Профиль меняется в главном меню.</p><div id="roll-fields">${rolls.map(rollRow).join('')}</div><button class="soft-btn full" type="button" data-action="add-roll">＋ Добавить формулу</button><div class="divider"></div><h3 class="serif">Свои переменные</h3><div id="variable-fields">${custom.map(([key,value])=>variableRow(key,value)).join('')}</div><button class="soft-btn full" type="button" data-action="add-variable">＋ Добавить переменную</button>${textArea('note','Примечание',item?.note)}<div class="form-actions"><button class="primary-btn" type="submit">Сохранить способность</button>${item?'<button class="danger-btn" type="button" data-action="delete-card">Удалить</button>':''}</div></form>`);
  modal.dataset.section=sectionId;modal.dataset.item=itemId||'';
  modal.querySelector('form').onsubmit=e=>{
    e.preventDefault();const form=e.target,data=formData(form);
    if(!data.title.trim())return toast('Укажите название');
    const customVars={};
    for(const row of form.querySelectorAll('.variable-row')){const key=row.querySelector('.var-name').value.trim().toUpperCase(),num=Number(row.querySelector('.var-value').value);if(key){if(!/^[A-Z][A-Z0-9_]*$/.test(key)||!Number.isFinite(num)||profileOnlyKeys.has(key)||c.choices.some(choice=>choice.options.some(option=>option.key===key)))return toast('Проверьте свои переменные');customVars[key]=num;}}
    const vars={...variablesFor(c),...customVars},newRolls=[];
    for(const row of form.querySelectorAll('.roll-row')){const label=row.querySelector('.roll-label').value.trim(),formula=row.querySelector('.roll-formula').value.trim();if(formula){try{rollFormula(formula,vars,false);}catch(err){return toast(err.message);}newRolls.push({label:label||'Бросок',formula});}}
    const limit=data.usesMax.trim();if(limit&&(!Number.isInteger(Number(limit))||Number(limit)<1||Number(limit)>99))return toast('Использований в день: от 1 до 99');const updated={id:item?.id||uid(),title:data.title.trim(),tag:data.tag.trim(),meta:data.meta.trim(),description:data.description.trim(),onlyVariable:data.onlyVariable,note:data.note.trim(),rolls:newRolls};
    if(limit){updated.usesMax=Number(limit);updated.usesRemaining=item?.usesRemaining===undefined?Number(limit):Math.min(Number(limit),item.usesRemaining);}if(item){Object.assign(item,updated);if(!limit){delete item.usesMax;delete item.usesRemaining;}}else s.items.push(updated);
    c.variables=customVars;save();closeModal();render();
  };
}
function rollRow(r={label:'',formula:''}){return `<div class="field-row roll-row"><input class="roll-label" aria-label="Название броска" placeholder="Название" value="${esc(r.label)}"><input class="roll-formula" aria-label="Формула" placeholder="1d20 + 3" value="${esc(r.formula)}"><button type="button" class="icon-btn" data-action="remove-row" aria-label="Удалить формулу">×</button></div>`;}
function variableRow(key='',value=0){return `<div class="field-row variable-row"><input class="var-name" aria-label="Имя переменной" placeholder="CHAR" value="${esc(key)}"><input class="var-value" aria-label="Значение" type="number" value="${esc(value)}"><button type="button" class="icon-btn" data-action="remove-row" aria-label="Удалить переменную">×</button></div>`;}
function conditionOptions(selected=''){return `<option value="" ${!selected?'selected':''}>Всегда</option>${(current().choices||[]).flatMap(choice=>choice.options.map(option=>`<option value="${esc(option.key)}" ${selected===option.key?'selected':''}>${esc(choice.name)} · ${esc(option.label)} [${esc(option.key)}]</option>`)).join('')}`;}
function infoEditor(sectionId,index=null){
  const s=section(sectionId),row=index===null?null:s.items[index];
  openModal(`<form id="info-form">${modalHead(current().name,row?'Значение и формула':'Новая строка')}${field('label','Название',row?.label)}${field('formula','Формула (если значение вычисляется)',row?.formula||'')}${field('suffix','Единица измерения',row?.suffix||'')}${textArea('value','Текстовое значение',row?.value||'')}<label for="onlyVariable">Показывать при выборе</label><select name="onlyVariable" id="onlyVariable">${conditionOptions(row?.onlyVariable)}</select><p class="note">Если формула заполнена, в карточке видно только её итоговое значение. Например: 30 + 5 * [SLOT].</p><div class="form-actions"><button class="primary-btn" type="submit">Сохранить</button>${row?'<button class="danger-btn" type="button" data-action="delete-info">Удалить</button>':''}</div></form>`);
  modal.dataset.section=sectionId;modal.dataset.index=index===null?'':String(index);
  modal.querySelector('form').onsubmit=e=>{e.preventDefault();const data=formData(e.target);if(!data.label.trim())return toast('Укажите название');if(data.formula.trim()){try{PetBookFormula.calculate(data.formula,variablesFor(current()));}catch(err){return toast(err.message);}}if(row)Object.assign(row,data);else s.items.push(data);save();closeModal();render();};
}
function statEditor(sectionId,index=null){
  const s=section(sectionId),row=index===null?null:s.items[index];
  const scoreFormula=row?.scoreFormula??String(row?.score??10),saveFormula=row?.saveFormula??String(row?.save??'[MOD]');
  openModal(`<form id="stat-form">${modalHead(current().name,'Характеристика')}${field('label','Название',row?.label||'')}${field('scoreFormula','Значение · формула',scoreFormula)}<p class="note">Модификатор всегда считается по правилу D&D: ⌊(значение − 10) / 2⌋. ${row?.label?`Переменная ${esc(familiarVar(row.label))} содержит этот модификатор.`:''}</p>${field('saveFormula','Спасбросок · формула',saveFormula)}<p class="note">[SCORE] — значение характеристики, [MOD] — вычисленный модификатор. [STR]–[CHA] — модификаторы вашего персонажа.</p><div class="form-actions"><button class="primary-btn" type="submit">Сохранить</button>${row?'<button class="danger-btn" type="button" data-action="delete-stat">Удалить</button>':''}</div></form>`);
  modal.dataset.section=sectionId;modal.dataset.index=index===null?'':String(index);
  modal.querySelector('form').onsubmit=e=>{e.preventDefault();const d=formData(e.target),value={label:d.label.trim(),scoreFormula:d.scoreFormula.trim(),saveFormula:d.saveFormula.trim()};if(!value.label)return toast('Укажите название');try{const vars=variablesFor(current()),score=PetBookFormula.calculate(value.scoreFormula,vars).total;if(!Number.isInteger(score)||score<1||score>30)return toast('Значение характеристики должно быть от 1 до 30');const mod=Math.floor((score-10)/2);PetBookFormula.calculate(value.saveFormula,{...vars,SCORE:score,MOD:mod});}catch(err){return toast(err.message);}if(row){Object.assign(row,value);delete row.modFormula;}else s.items.push(value);save();closeModal();render();};
}
function skillEditor(sectionId,index=null){
  const s=section(sectionId),skill=index===null?null:s.skills?.[index];
  const bonusFormula=skill?.bonusFormula??(skill?.bonus!==undefined?signed(skill.bonus):'+0');
  openModal(`<form id="skill-form">${modalHead(current().name,skill?'Навык':'Новый навык')}${field('label','Название',skill?.label||'')}${field('bonusFormula','Бонус · формула',bonusFormula)}<p class="note">Число (например, +4 или -1) или формула с переменными, например [F_DEX] + [PROF].</p>${field('note','Примечание',skill?.note||'')}<div class="form-actions"><button class="primary-btn" type="submit">Сохранить</button>${skill?'<button class="danger-btn" type="button" data-action="delete-skill">Удалить</button>':''}</div></form>`);
  modal.dataset.section=sectionId;modal.dataset.index=index===null?'':String(index);
  modal.querySelector('form').onsubmit=e=>{e.preventDefault();const d=formData(e.target),label=d.label.trim(),bonusFormula=d.bonusFormula.trim(),note=d.note.trim();if(!label)return toast('Укажите название');let total;try{total=PetBookFormula.calculate(bonusFormula,variablesFor(current())).total;}catch(err){return toast(err.message);}if(!Number.isInteger(total))return toast('Бонус навыка должен быть целым числом');const value={label,bonusFormula,...(note?{note}:{})};s.skills ||= [];if(skill){Object.assign(skill,value);delete skill.bonus;if(!note)delete skill.note;}else s.skills.push(value);if(label.toLocaleLowerCase()==='восприятие')current().perceptionBonus=total;save();closeModal();render();};
}
function metricsEditor(){const c=current();openModal(`${modalHead(c.name,'Боевые показатели')}<p class="note">Нажмите на показатель, чтобы открыть его формулу.</p>${(c.metrics||[]).map((m,i)=>`<button class="creature-card" data-action="edit-metric" data-index="${i}"><span class="sigil">${esc(m.icon||'◇')}</span><span><strong>${esc(m.label)}</strong><small>${esc(metricValue(m,c))}</small></span><span class="chev">›</span></button>`).join('')}<button class="soft-btn full" data-action="add-metric">＋ Показатель</button>`);}
function perceptionEditor(){const c=current(),p=c.perception||{};openModal(`<form>${modalHead(c.name,'Пассивное восприятие')}${field('value','Готовое значение',p.formula?'':p.value??'','number')}${field('formula','Формула (имеет приоритет)',p.formula||'')}<p class="note">Обычно 10 + бонус проверки Мудрости (Восприятие). [PERCEPTION_BONUS] — бонус навыка, если он указан, иначе модификатор Мудрости существа [F_WIS].</p><button class="primary-btn full" type="submit">Сохранить</button></form>`);modal.querySelector('form').onsubmit=e=>{e.preventDefault();const d=formData(e.target),formula=d.formula.trim();if(formula){try{PetBookFormula.calculate(formula,variablesFor(c));}catch(err){return toast(err.message);}c.perception={formula};}else{const value=Number(d.value);if(!d.value.trim()||!Number.isInteger(value)||value<0)return toast('Введите целое значение от 0');c.perception={value};}save();closeModal();render();};}
function speedsEditor(){const c=current();openModal(`<form>${modalHead(c.name,'Скорость')}${SPEED_MODES.map(([key,label])=>`<div class="speed-edit"><h3>${label}</h3><div class="form-grid"><div>${field(key+'-value','Футы',c.speeds?.[key]?.formula||c.speeds?.[key]?.value||'')}</div><div>${field(key+'-note','Примечание',c.speeds?.[key]?.note||'')}</div></div></div>`).join('')}<p class="note">Пустое поле скрывает вид скорости. В поле футов можно указать число или формулу с переменными.</p><button class="primary-btn full" type="submit">Сохранить</button></form>`);modal.querySelector('form').onsubmit=e=>{e.preventDefault();const d=formData(e.target),next={};for(const [key] of SPEED_MODES){const input=d[key+'-value'].trim();if(!input)continue;const note=d[key+'-note'].trim(),number=Number(input);if(Number.isInteger(number)&&number>=0)next[key]={value:number,note,onlyVariable:c.speeds?.[key]?.onlyVariable||''};else{try{PetBookFormula.calculate(input,variablesFor(c));}catch(err){return toast(err.message);}next[key]={formula:input,note,onlyVariable:c.speeds?.[key]?.onlyVariable||''};}}c.speeds=next;save();closeModal();render();};}
function defensesEditor(){const c=current();openModal(`<form>${modalHead(c.name,'Защита')}${textArea('damageImmunities','Иммунитет к урону — через запятую',(c.defenses?.damageImmunities||[]).join(', '))}${textArea('conditionImmunities','Иммунитет к состояниям — через запятую',(c.defenses?.conditionImmunities||[]).join(', '))}${textArea('resistances','Сопротивление урону — через запятую',(c.defenses?.resistances||[]).join(', '))}${textArea('vulnerabilities','Уязвимости — через запятую',(c.defenses?.vulnerabilities||[]).join(', '))}<p class="note">Коснитесь значка на карточке, чтобы увидеть название.</p><button class="primary-btn full" type="submit">Сохранить</button></form>`);modal.querySelector('form').onsubmit=e=>{e.preventDefault();const d=formData(e.target);c.defenses={damageImmunities:defenseItems(d.damageImmunities),conditionImmunities:defenseItems(d.conditionImmunities),resistances:defenseItems(d.resistances),vulnerabilities:defenseItems(d.vulnerabilities)};save();closeModal();render();};}
function metricEditor(index=null){
  const c=current(),metric=index===null?null:c.metrics[index];
  openModal(`<form id="metric-form">${modalHead(c.name,metric?'Формула показателя':'Новый показатель')}${field('label','Название',metric?.label)}${field('icon','Значок',metric?.icon||'◇')}${field('formula','Формула',metric?.formula||'')}${field('value','Постоянное значение (если формула пустая)',metric?.value||'')}<p class="note">Пример: 11 + [SLOT] + 2 * [OPTION_A]. Доступны +, −, ×, ÷, скобки и функции min, max, floor, ceil. Переменные вариантов задаются в параметрах карточки.</p><label class="check-label"><input type="checkbox" name="signed" ${metric?.signed?'checked':''}> Показывать знак «+» у положительного значения</label><div class="form-actions"><button class="primary-btn" type="submit">Сохранить</button>${metric?'<button class="danger-btn" type="button" data-action="delete-metric">Удалить</button>':''}</div></form>`);
  modal.dataset.index=index===null?'':String(index);
  modal.querySelector('form').onsubmit=e=>{e.preventDefault();const d=formData(e.target),value={label:d.label.trim(),icon:d.icon.trim(),formula:d.formula.trim(),value:d.value.trim(),signed:!!d.signed};if(!value.label)return toast('Укажите название');if(value.formula){try{PetBookFormula.calculate(value.formula,variablesFor(c));}catch(err){return toast(err.message);}}else if(!value.value)return toast('Укажите формулу или постоянное значение');if(metric)Object.assign(metric,value);else c.metrics.push(value);save();closeModal();render();};
}
function cloneData(value){return JSON.parse(JSON.stringify(value));}
function isBattleFamiliarCard(c){
  if(!c)return false;
  return c.name?.trim().toLocaleLowerCase()==='боевой фамильяр'||c.subtitle?.trim().toLocaleLowerCase()==='battle familiar'||/35656-battle-familiar/i.test(c.source||'');
}
function battleFamiliarTempHp(c){
  const vars=variablesFor(c);
  if(!['POWERFUL','STEALTHY','FLYING'].some(key=>vars[key]===1))return null;
  return 20+10*(vars.POWERFUL||0)+5*Math.max(0,(vars.SLOT||2)-2);
}
function toggleBattleFamiliar(c,enable){
  if(!c||isBattleFamiliarCard(c))return;
  if(enable){
    if(c.battleFamiliar?.active)return;
    const prevSlot=Number(c.battleFamiliar?.slot),prevForm=c.battleFamiliar?.form||'';
    const snapshot={variables:cloneData(c.variables||{}),choices:cloneData(c.choices||[]),metrics:cloneData(c.metrics||[]),perception:cloneData(c.perception||null),perceptionBonus:c.perceptionBonus??null,speeds:cloneData(c.speeds||{}),defenses:cloneData(c.defenses||{}),sections:cloneData(c.sections||[])};
    const tpl=battleFamiliarTemplate();
    const slot=Number.isInteger(prevSlot)&&prevSlot>=2&&prevSlot<=9?prevSlot:Math.max(2,Number(state.profile?.spellLevel)||2);
    tpl.variables.SLOT=slot;
    tpl.choices[0].selected=prevForm;
    const baseHpMetric=snapshot.metrics.find(isHpMetric);
    if(baseHpMetric)tpl.metrics[1]=cloneData(baseHpMetric);
    const hitDiceRow=(snapshot.sections||[]).filter(s=>s.kind==='info').flatMap(s=>s.items||[]).find(r=>/кости\s+хитов/i.test(r.label||''));
    if(hitDiceRow)tpl.sections[3].items.unshift(cloneData(hitDiceRow));
    Object.assign(c,tpl);
    const tempHp=battleFamiliarTempHp(c);
    if(tempHp!==null)c.hpTemp=tempHp;
    c.battleFamiliar={active:true,slot,form:prevForm,tempGranted:tempHp!==null,lastTempHp:tempHp,snapshot};
    toast(tempHp!==null?`Активирован «Боевой фамильяр» (+${tempHp} врем. хитов)`:'Активирован «Боевой фамильяр» — выберите форму');
  }else{
    if(!c.battleFamiliar?.active)return;
    const {snapshot}=c.battleFamiliar;
    if(snapshot)Object.assign(c,cloneData(snapshot));
    c.hpTemp=0;
    const maximum=maxHp(c);
    if(maximum!==null&&Number.isInteger(c.hpCurrent))c.hpCurrent=Math.min(maximum,c.hpCurrent);
    c.battleFamiliar={active:false,slot:c.battleFamiliar.slot,form:c.battleFamiliar.form};
    toast('«Боевой фамильяр» отключён');
  }
}
function showMore(){
  const c=current();
  const bfBlock=!isBattleFamiliarCard(c)?`<div class="more-spell"><label class="check-label"><input type="checkbox" id="battle-familiar-toggle" ${c.battleFamiliar?.active?'checked':''}> Боевой фамильяр</label><p class="note">Заклинание 2 ур.: заменяет статистику на Боевого фамильяра (сохраняя тип, мировоззрение, хиты и кости хитов) и даёт временные хиты.</p></div><div class="divider"></div>`:'';
  openModal(`${modalHead(c.name,'Настройки карточки')}${bfBlock}<p class="note">Вернуть хиты к максимуму, обнулить временные хиты и восстановить использования способностей.</p><button class="soft-btn full" data-action="reset-all">↺ Сбросить всё</button><button class="danger-btn full more-delete" data-action="delete-creature">Удалить компаньона</button>`);
}
function resetAll(){const c=current(),maximum=maxHp(c);if(maximum!==null)c.hpCurrent=maximum;c.hpTemp=0;for(const section of c.sections)if(section.kind==='cards')for(const item of section.items)if(Number.isInteger(item.usesMax))item.usesRemaining=item.usesMax;save();closeModal();render();toast('Ресурсы восстановлены');}
function hpCalculator(){
  const c=current(),maximum=maxHp(c);
  if(maximum===null)return toast('Укажите числовое значение хитов');
  const keys=['7','8','9','4','5','6','1','2','3','0','+','-'];
  openModal(`${modalHead(c.name,'Хиты')}<div class="hp-summary"><span>♡</span><strong>${currentHp(c)} / ${maximum}</strong></div><p class="hp-temp">Временные хиты: ${Math.max(0,Number(c.hpTemp)||0)}</p><div class="hp-input-row"><input id="hp-amount" inputmode="none" readonly aria-label="Количество хитов" placeholder="Введите число"><button class="hp-key" data-action="hp-backspace" aria-label="Стереть последний символ">⌫</button></div><div class="hp-keys">${keys.map(key=>`<button class="hp-key" data-action="hp-key" data-key="${key}">${key}</button>`).join('')}</div><div class="hp-actions"><button data-action="hp-apply" data-mode="temp">Врем.</button><button data-action="hp-apply" data-mode="heal">Лечение</button><button data-action="hp-apply" data-mode="damage">Урон</button></div><div class="hp-footer"><button class="text-btn" data-action="hp-apply" data-mode="set">Установить значение</button><button class="text-btn" data-action="edit-hp-formula">Формула максимума</button></div>`,'hp-dialog');
}
function applyHp(mode){
  const c=current(),input=modal.querySelector('#hp-amount'),maximum=maxHp(c);
  if(maximum===null)return toast('Не удалось определить максимум хитов');
  let amount;
  try {amount=PetBookFormula.calculate(input.value,{}).total;}catch(err){return toast(err.message);}
  if(!Number.isInteger(amount)||amount<0)return toast('Введите целое число от 0');
  const previous=currentHp(c),temp=Math.max(0,Number(c.hpTemp)||0);
  if(mode==='damage'){
    c.hpTemp=Math.max(0,temp-amount);
    c.hpCurrent=Math.max(0,previous-Math.max(0,amount-temp));
    if(temp>0&&c.hpTemp===0&&c.battleFamiliar?.active){
      toggleBattleFamiliar(c,false);
      toast('Временные хиты закончились — «Боевой фамильяр» отключён');
    }
  }
  if(mode==='heal')c.hpCurrent=Math.min(maximum,previous+amount);
  if(mode==='temp')c.hpTemp=Math.max(temp,amount);
  if(mode==='set')c.hpCurrent=Math.min(maximum,amount);
  save();render();hpCalculator();
}
function rollFormula(formula,variables,doRoll=true){return PetBookFormula.calculate(formula,variables,doRoll?true:'validate');}
function showDiceResult(title,formula){try{const result=rollFormula(formula,variablesFor(current()));const el=document.querySelector('#toast');el.innerHTML=`<strong>${esc(title)}</strong><span class="roll-total">${esc(result.total)}</span><small>${esc(formula)}${result.detail?' · '+esc(result.detail):''}</small>`;el.classList.add('result-toast','show');clearTimeout(toast.timer);toast.timer=setTimeout(()=>{el.classList.remove('show','result-toast');},4500);}catch(err){toast(err.message);}}
function showRoll(sectionId,itemId,rollIndex){
  const item=section(sectionId).items.find(x=>x.id===itemId),roll=item.rolls[rollIndex];
  showDiceResult(`${item.title} · ${roll.label}`,roll.formula);
}
function showInlineRoll(button){const title=button.closest('.ability')?.querySelector('h3')?.textContent||button.closest('.info-entry')?.querySelector('strong')?.textContent||'Бросок';showDiceResult(title,button.dataset.formula);}
function showStatRoll(sectionId,index,kind){const row=section(sectionId)?.items[index];if(!row)return;const bonus=statValues(row,current())[kind];if(!Number.isInteger(bonus))return toast('Проверьте формулу характеристики');showDiceResult(`${row.label} · ${kind==='mod'?'Проверка':'Спасбросок'}`,`1d20${bonus>=0?'+':''}${bonus}`);}
function showSkillRoll(sectionId,index){const skill=section(sectionId)?.skills?.[index];if(!skill)return;const bonus=skillBonus(skill,current());if(!Number.isInteger(bonus))return toast('Проверьте формулу навыка');showDiceResult(`${skill.label} · Проверка`,`1d20${bonus>=0?'+':''}${bonus}`);}
function importUrl(){openModal(`<form id="url-form">${modalHead('ИМПОРТ','Импорт с сайта')}${field('url','Ссылка на dnd.su','','url')}<p class="note">После импорта проверьте карточку: формат страниц сайта может меняться.</p><button class="primary-btn full" type="submit">Импортировать</button></form>`);modal.querySelector('form').onsubmit=async e=>{e.preventDefault();const button=e.target.querySelector('button[type=submit]');button.disabled=true;button.textContent='Загружаю…';const owner=state,collection=activeCollection();try{const response=await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:e.target.elements.namedItem('url').value})});const data=await response.json();if(leavingAccount||state!==owner||activeCollection()!==collection)return;if(!response.ok)throw Error(data.error||'Не удалось импортировать');data.id=uid();data.sections=(data.sections||[]).map(s=>({...s,id:uid(),items:s.items.map(item=>({...item,id:item.id||uid()}))}));data.metrics=data.metrics||[];data.sourceNotesChecked=true;upgradeCreature(data);state.creatures.unshift(data);selected=data.id;save();closeModal();render();toast('Карточка импортирована');}catch(err){toast(err.message);}finally{button.disabled=false;button.textContent='Импортировать';}};}
function exportJson(all=true){
  activeCollection().selected=selected;
  const data=all?state:{version:3,profile:state.profile,creatures:state.creatures};
  const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;
  a.download=all?'companions-collections.json':'companions.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function validImportedProfile(data){
  if(data.profile&&Number.isInteger(data.profile.level)&&data.profile.level>=1&&data.profile.level<=20&&Number.isInteger(data.profile.spellLevel)&&data.profile.spellLevel>=1&&data.profile.spellLevel<=9&&ABILITIES.some(([key])=>key===data.profile.spellAbility)&&ABILITIES.every(([key])=>Number.isInteger(data.profile.abilities?.[key])&&data.profile.abilities[key]>=1&&data.profile.abilities[key]<=30))return data.profile;
  return null;
}
function importData(data){
  const importedProfile=validImportedProfile(data);
  if(Array.isArray(data.collections)){
    if(!data.collections.length||state.collections.length+data.collections.length>200)throw Error('Некорректное количество коллекций');
    const collections=data.collections.map(c=>{
      if(!c||typeof c.name!=='string'||!c.name.trim()||c.name.length>100||!Array.isArray(c.creatures))throw Error('Неверный формат коллекции');
      const creatures=c.creatures.length?normalizeImport(c.creatures):[];creatures.forEach(upgradeCreature);
      return {id:uid(),name:c.name.trim(),creatures,selected:null};
    });
    if(importedProfile)state.profile=importedProfile;
    activeCollection().selected=selected;state.collections.push(...collections);state.activeCollection=collections[0].id;selected=null;
    return `Добавлено коллекций: ${collections.length}`;
  }
  const items=Array.isArray(data.creatures)&&!data.creatures.length?[]:normalizeImport(data);items.forEach(upgradeCreature);
  if(importedProfile)state.profile=importedProfile;
  state.creatures.unshift(...items);if(items.length)selected=items[0].id;
  return `Импортировано: ${items.length}`;
}
function normalizeImport(data){const creatures=Array.isArray(data)?data:Array.isArray(data.creatures)?data.creatures:[data];if(!creatures.length||creatures.some(c=>!c||typeof c.name!=='string'||!Array.isArray(c.sections)))throw Error('Неверный формат JSON');return creatures.map(c=>({...c,id:uid(),variables:c.variables||{},metrics:c.metrics||[],choices:Array.isArray(c.choices)?c.choices.map(choice=>({...choice,id:uid()})):[],sections:c.sections.map(s=>({...s,id:uid(),kind:['cards','info','stats'].includes(s.kind)?s.kind:'info',items:Array.isArray(s.items)?s.items.map(item=>({...item,id:uid()})):[]}))}));}
document.querySelector('#json-file').addEventListener('change',async e=>{
  const file=e.target.files[0];if(!file)return;
  const owner=state,collection=activeCollection();
  try{
    if(file.size>5_000_000)throw Error('Файл превышает 5 МБ');
    const data=JSON.parse(await file.text());
    if(leavingAccount||state!==owner||activeCollection()!==collection)return;
    if(!data||typeof data!=='object')throw Error('Неверный формат JSON');
    const message=importData(data);save();render();recoverSourceNotes(current());toast(message);
  }catch(err){toast(err.message);}e.target.value='';
});
document.addEventListener('change',e=>{
  if(e.target.id==='battle-familiar-toggle'){toggleBattleFamiliar(current(),e.target.checked);save();closeModal();render();return;}
  if(e.target.classList.contains('choice-select')){const c=current(),choice=c.choices.find(x=>x.id===e.target.dataset.choice);if(choice){choice.selected=e.target.value;if(c.battleFamiliar?.active&&choice.options.some(o=>o.key==='POWERFUL')){c.battleFamiliar.form=choice.selected;const tempHp=battleFamiliarTempHp(c);if(tempHp!==null&&(!c.battleFamiliar.tempGranted||c.hpTemp===c.battleFamiliar.lastTempHp)){c.hpTemp=tempHp;c.battleFamiliar.tempGranted=true;c.battleFamiliar.lastTempHp=tempHp;toast(`Получено временных хитов: ${tempHp}`);}}save();render();}}
  if(e.target.classList.contains('var-select')){const key=e.target.dataset.var,c=current();if(c){c.variables ||= {};c.variables[key]=Number(e.target.value);if(c.battleFamiliar?.active&&key==='SLOT'){c.battleFamiliar.slot=Number(e.target.value);const tempHp=battleFamiliarTempHp(c);if(tempHp!==null&&(!c.battleFamiliar.tempGranted||c.hpTemp===c.battleFamiliar.lastTempHp)){c.hpTemp=tempHp;c.battleFamiliar.tempGranted=true;c.battleFamiliar.lastTempHp=tempHp;}}save();render();}}
});
modal.addEventListener('cancel',event=>{if(authBusy)event.preventDefault();});
document.addEventListener('load',e=>{if(e.target.matches?.('.account-avatar img'))e.target.classList.add('loaded');},true);
document.addEventListener('error',e=>{if(e.target.matches?.('.account-avatar img'))e.target.hidden=true;},true);
document.addEventListener('input',e=>{if(e.target.id==='search')document.querySelector('#library-list').innerHTML=renderList(e.target.value);});
document.addEventListener('click',e=>{const button=e.target.closest('[data-action]');if(!button)return;const a=button.dataset.action,sid=button.dataset.section,id=button.dataset.item,index=button.dataset.index===''?null:Number(button.dataset.index);if(a==='login')startLogin();else if(a==='register')authEditor('register');else if(a==='set-credentials')authEditor('credentials');else if(a==='logout')logout();else if(a==='collections')showCollections();else if(a==='new-collection')collectionEditor(true);else if(a==='edit-collection')collectionEditor();else if(a==='delete-collection')deleteCollection(button.dataset.id||null);else if(a==='switch-collection')switchCollection(button.dataset.id);else if(a==='retry-sync'){if(conflict)toast('Сначала экспортируйте правки и загрузите актуальную версию с сервера');else flushSync();}else if(a==='reload-account')reloadAccount();else if(a==='transfer-guest')transferGuest();else if(a==='dismiss-transfer')dismissTransfer();else if(a==='export-current')exportJson(false);else if(a==='close')closeModal();else if(a==='library'){selected=null;save();render();}else if(a==='open'){selected=button.dataset.id;save();render();recoverSourceNotes(current());}else if(a==='edit-profile')profileEditor();else if(a==='add-choice')choiceEditor();else if(a==='edit-choice')choiceEditor(button.dataset.choice);else if(a==='new-creature')creatureEditor(true);else if(a==='edit-creature')creatureEditor();else if(a==='new-section')sectionEditor();else if(a==='edit-section')sectionEditor(sid);else if(a==='add-item'){section(sid).kind==='cards'?cardEditor(sid):section(sid).kind==='info'?infoEditor(sid):statEditor(sid);}else if(a==='edit-card')cardEditor(sid,id);else if(a==='edit-info')infoEditor(sid,index);else if(a==='edit-stat')statEditor(sid,index);else if(a==='add-skill')skillEditor(sid);else if(a==='edit-skill')skillEditor(sid,index);else if(a==='roll-skill')showSkillRoll(sid,index);else if(a==='roll-stat-check')showStatRoll(sid,index,'mod');else if(a==='roll-stat-save')showStatRoll(sid,index,'save');else if(a==='edit-perception')perceptionEditor();else if(a==='edit-speeds')speedsEditor();else if(a==='edit-defenses')defensesEditor();else if(a==='toggle-icon'){const wasOpen=button.classList.contains('show-label');document.querySelectorAll('.icon-tile.show-label').forEach(tile=>{tile.classList.remove('show-label');tile.setAttribute('aria-expanded','false');});if(!wasOpen){button.classList.add('show-label');button.setAttribute('aria-expanded','true');const caption=button.querySelector('.icon-caption');if(button.closest('.aux-metrics')){caption.style.position='fixed';caption.style.bottom='auto';caption.style.transform='none';caption.style.left='0px';caption.style.top='0px';const tile=button.getBoundingClientRect(),size=caption.getBoundingClientRect();caption.style.left=`${Math.max(8,Math.min(tile.left+(tile.width-size.width)/2,window.innerWidth-size.width-8))}px`;caption.style.top=`${tile.top-size.height-8<8?tile.bottom+8:tile.top-size.height-8}px`;}else{caption.style.transform='translateX(-50%)';const bounds=caption.getBoundingClientRect(),shift=Math.max(8-bounds.left,Math.min(0,window.innerWidth-8-bounds.right));caption.style.transform=`translateX(calc(-50% + ${shift}px))`; } }}else if(a==='edit-metrics')metricsEditor();else if(a==='edit-metric')metricEditor(index);else if(a==='open-hp')hpCalculator();else if(a==='edit-hp-formula')metricEditor(current().metrics.findIndex(isHpMetric));else if(a==='more')showMore();else if(a==='reset-all')resetAll();else if(a==='roll-inline')showInlineRoll(button);else if(a==='roll')showRoll(sid,id,Number(button.dataset.roll));else if(a==='use-ability'){const item=section(sid).items.find(x=>x.id===id);if(item&&item.usesRemaining>0){item.usesRemaining--;save();render();}}else if(a==='reset-ability'){const item=section(sid).items.find(x=>x.id===id);if(item&&Number.isInteger(item.usesMax)){item.usesRemaining=item.usesMax;save();render();}}else if(a==='hp-key'){const input=modal.querySelector('#hp-amount');if(input.value.length<32)input.value+=button.dataset.key;}else if(a==='hp-backspace'){const input=modal.querySelector('#hp-amount');input.value=input.value.slice(0,-1);}else if(a==='hp-apply')applyHp(button.dataset.mode);else if(a==='import-url')importUrl();else if(a==='import-json')document.querySelector('#json-file').click();else if(a==='export-json')exportJson();else if(a==='add-roll')document.querySelector('#roll-fields').insertAdjacentHTML('beforeend',rollRow());else if(a==='add-variable')document.querySelector('#variable-fields').insertAdjacentHTML('beforeend',variableRow('',0));else if(a==='add-choice-option')document.querySelector('#choice-options').insertAdjacentHTML('beforeend',choiceOptionRow());else if(a==='add-metric')metricEditor();else if(a==='remove-row')button.parentElement.remove();else if(a==='delete-creature'){if(confirm(`Удалить «${current().name}»? Это действие нельзя отменить.`)){state.creatures=state.creatures.filter(c=>c.id!==selected);selected=null;save();closeModal();render();}}else if(a==='delete-section'){if(confirm('Удалить раздел?')){current().sections=current().sections.filter(s=>s.id!==modal.dataset.section);save();closeModal();render();}}else if(a==='delete-card'){if(confirm('Удалить способность?')){const s=section(modal.dataset.section);s.items=s.items.filter(x=>x.id!==modal.dataset.item);save();closeModal();render();}}else if(a==='delete-choice'){if(confirm('Удалить параметр? Формулы с его переменными придётся поправить вручную.')){const id=modal.dataset.choice,c=current(),removed=c.choices.find(choice=>choice.id===id),keys=new Set((removed?.options||[]).map(option=>option.key));c.choices=c.choices.filter(choice=>choice.id!==id);for(const section of c.sections)for(const item of section.items)if(keys.has(item.onlyVariable))item.onlyVariable='';save();closeModal();render();}}else if(a==='delete-metric'){current().metrics.splice(Number(modal.dataset.index),1);save();closeModal();render();}else if(a==='delete-info'||a==='delete-stat'){const s=section(modal.dataset.section);s.items.splice(Number(modal.dataset.index),1);save();closeModal();render();}else if(a==='delete-skill'){const s=section(modal.dataset.section);s.skills?.splice(Number(modal.dataset.index),1);save();closeModal();render();}else if(a==='move-section-inline'){const list=current().sections,at=list.findIndex(s=>s.id===sid),to=at+Number(button.dataset.direction);if(to>=0&&to<list.length){[list[at],list[to]]=[list[to],list[at]];save();render();}}else if(a==='move-section'){const list=current().sections,at=list.findIndex(s=>s.id===modal.dataset.section),to=at+Number(button.dataset.direction);if(to>=0&&to<list.length){[list[at],list[to]]=[list[to],list[at]];save();closeModal();render();}}});
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
bootstrap();
