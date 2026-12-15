'use strict';
const tg = window.Telegram?.WebApp;
const status = document.querySelector('#status');
const content = document.querySelector('#content');
const navigation = [...document.querySelectorAll('[data-tab]')];
let home;
let current = 'home';
let offerView = 'best';
let compareIds = new Set();
let generation = 0;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (typeof value === 'boolean') node[key] = value;
    else if (value != null) node.setAttribute(key, String(value));
  }
  node.append(...children.filter(child => child != null));
  return node;
}
function button(label, work, primary = false) {
  const node = el('button', { type:'button', class:primary ? 'primary' : '' }, label);
  node.onclick = async () => {
    node.disabled = true;
    try { await work(); } catch (error) { status.textContent = error.message; }
    finally { node.disabled = false; }
  };
  return node;
}
const row = (...items) => el('div',{class:'row'},...items);
const block = (label, ...items) => el('section',{},el('h2',{},label),...items);
function display(text) { return el('p',{class:'text'},text); }
function message(text) { status.textContent = text; }
async function api(path, action) {
  if (!tg?.initData) throw new Error('Откройте приложение из личного чата с ботом.');
  const response = await fetch('/api/' + path,{method:action ? 'POST' : 'GET',cache:'no-store',
    headers:{Authorization:'tma ' + tg.initData,...(action ? {'Content-Type':'application/json'} : {})},
    body:action ? JSON.stringify(action) : undefined});
  if (!response.ok) throw new Error(({400:'Проверьте введённые параметры.',401:'Откройте приложение из личного чата с ботом заново.',
    409:'Данные изменились. Откройте список и повторите действие.',429:'Подождите несколько секунд и попробуйте снова.'})[response.status]
    ?? 'Действие сейчас недоступно.');
  return response.json();
}
function summary() {
  const count = item => item.total + (item.more ? '+' : '');
  return block('Сводка',
    display('Активные поиски: ' + home.active),
    home.legacy ? display('Прежний фильтр: ' + (home.legacy.active ? 'включён' : 'выключен')) : null,
    display('Каналы мониторинга: ' + home.sources),
    display('Лучшие предложения: ' + count(home.best) + ' · Избранное: ' + count(home.favorites)),
    row(button('Создать поиск',chooseSearch,true),button('Лучшие предложения',() => navigate('offers'))));
}
async function navigate(tab) {
  current = tab;
  const id = ++generation;
  navigation.forEach(btn => btn.dataset.tab === tab ? btn.setAttribute('aria-current','page') : btn.removeAttribute('aria-current'));
  const snapshot = await api('home');
  if (id !== generation) return;
  home = snapshot;
  message(home.monitoring ? 'Мониторинг запущен' : 'Мониторинг пока не запущен');
  if (tab === 'home') return content.replaceChildren(summary());
  if (tab === 'searches') return listSearches();
  if (tab === 'offers') return listOffers();
  const result = await api('reports');
  if (id === generation) content.replaceChildren(block('Отчёты',display(result.text)),
    block('Расходы',display(result.costs)),button('История предложений',() => { offerView='history'; return navigate('offers'); }));
}
function listSearches() {
  content.replaceChildren(el('h2',{},'Мои поиски'),button('Создать поиск',chooseSearch,true));
  if (home.legacy) content.append(block('Прежний фильтр',
    display(home.legacy.active ? 'Включён' : 'Выключен'),display(home.legacy.conditions),
    display('В чате с ботом: /filters для просмотра. Для изменения используйте /setprice, /nights, /dates, /addcity, /rmcity, /addarrcity и /rmarrcity.')));
  if (!home.profiles.length && !home.legacy) content.append(display('Поисков пока нет. Создайте первый, чтобы получать подходящие предложения.'));
  for (const saved of home.profiles) {
    content.append(el('article',{},el('h3',{},saved.name),
      display((saved.enabled ? 'Включён' : 'Выключен') + ' · ' + (saved.profile.hard.destinationIds?.join(', ') || 'Любые направления')),
      row(button('Изменить',() => editSearch(saved)),button(saved.enabled ? 'Выключить' : 'Включить',async () => {
        await save({...saved,enabled:!saved.enabled},saved.revision,crypto.randomUUID());
      }),home.ai ? button('Ключевые слова',() => keywords(saved)) : null)));
  }
}
function chooseSearch() {
  generation++;
  content.replaceChildren(block('Новый поиск',
    button('Ввести параметры',() => editSearch(),true),
    home.ai ? button('Описать своими словами',draftForm) : null));
}
function opt(values, selected) {
  return values.map(([value,label]) => el('option',{value,selected:value === selected},label));
}
function control(form, title, name, value, attrs = {}) {
  const input = el('input',{...attrs,name,value});
  form.append(el('label',{},title,input));
  return input;
}
function select(form,title,name,values,selected) {
  const field = el('select',{name},...opt(values,selected));
  form.append(el('label',{},title,field));
}
function checkbox(form,title,name,checked) {
  form.append(el('label',{},el('input',{type:'checkbox',name,checked}),title));
}
function fieldset(form,title) {
  const group = el('fieldset',{},el('legend',{},title));
  form.append(group);
  return group;
}
const csv = value => value.split(',').map(item=>item.trim()).filter(Boolean);
async function save(settings, expectedRevision, requestId) {
  const { name, enabled, instantExceptionalDeals, profile } = settings;
  await api('action',{kind:'save-profile',value:{name,enabled,instantExceptionalDeals,profile},expectedRevision,requestId});
  await navigate('searches');
}
function editSearch(settings, choice) {
  generation++;
  const previous = settings?.profile;
  const hard = previous?.hard ?? {};
  const preferred = previous?.preferred ?? {};
  const notifications = previous?.notifications;
  const travelers = previous?.travelers ?? [];
  const oldRooms = previous?.rooms ?? [];
  const pending = choice?.draft.pendingParty;
  const form = el('form');
  const requestId = crypto.randomUUID();
  const profileId = previous?.id ?? crypto.randomUUID();
  const info = fieldset(form,'Поиск');
  control(info,'Название','name',settings?.name ?? '',{required:true,maxlength:80});
  checkbox(info,'Поиск включён','enabled',settings?.enabled ?? true);
  const where = fieldset(form,'Маршрут и даты');
  control(where,'Коды городов вылета через запятую (MOW, LED)','origins',hard.originIds?.join(', '));
  control(where,'Коды стран или городов через запятую (TH, PYX)','destinations',hard.destinationIds?.join(', '));
  control(where,'Вылет не раньше','from',hard.departureDates?.from,{type:'date'});
  control(where,'Вылет не позже','to',hard.departureDates?.to,{type:'date'});
  control(where,'Минимум ночей','minNights',hard.nights?.min,{type:'number',min:1,max:90});
  control(where,'Максимум ночей','maxNights',hard.nights?.max,{type:'number',min:1,max:90});
  control(where,'Максимальный бюджет на всех','budget',hard.totalBudget?.amount,{type:'number',min:1,step:'0.01'});
  control(where,'Валюта бюджета','currency',hard.totalBudget?.currency ?? 'RUB',{maxlength:3});
  control(where,'Минимум звёзд отеля','stars',hard.minHotelStars,{type:'number',min:1,max:5});
  select(where,'Тип поездки','trip',[['','Любой'],['package','Тур'],['flight','Перелёт'],['hotel','Отель']],
    hard.tripTypes?.length === 1 ? hard.tripTypes[0] : '');
  checkbox(where,'Предпочитать прямой рейс','direct',preferred.maxFlightStops === 0);
  const people = fieldset(form,'Путешественники и номера');
  const ages = role => travelers.filter(person => person.role === role).map(person => person.age.kind === 'dob' ? person.age.dateOfBirth : person.age.years + '@' + person.age.asOf).join(', ');
  control(people,'Возраст взрослых или даты рождения через запятую','adults',ages('adult'),{required:true,placeholder:pending ? String(pending.adults) + ' взрослых' : '34, 36'});
  control(people,'Возраст детей или даты рождения через запятую','children',ages('child') || choice?.childDob,{placeholder:pending ? String(pending.children) + ' детей' : '2018-08-12'});
  control(people,'Номер каждого путешественника в том же порядке','rooms',travelers.map(person => oldRooms.find(room=>room.travelerIds.includes(person.id))?.id ?? '1').join(', ')
    || (pending ? [...Array(pending.adults)].map((_,i)=>Math.floor(i*choice.rooms/pending.adults)+1).concat(Array(pending.children).fill(1)).join(', ') : ''),{placeholder:'1, 1, 2, 2, 1'});
  const alerts = fieldset(form,'Уведомления');
  select(alerts,'Режим','delivery',[['instant','Сразу'],['digest','Сводка'],['off','Выключены']],notifications?.mode.kind ?? 'instant');
  control(alerts,'Время сводки','time',notifications?.mode.localTime ?? '09:00',{type:'time'});
  control(alerts,'Часовой пояс','zone',notifications?.timeZone ?? 'Europe/Moscow',{required:true});
  checkbox(alerts,'Срочно сообщать об исключительных предложениях','exceptional',settings?.instantExceptionalDeals ?? true);
  checkbox(alerts,'Показывать потенциально подходящие предложения','potential',previous?.showPotentialOffers ?? false);
  const submit = el('button',{class:'primary',type:'submit'},'Сохранить поиск');
  form.append(submit,button('Отмена',()=>navigate('searches')));
  content.replaceChildren(el('h2',{},settings?.revision ? 'Изменить поиск':'Новый поиск'),form);
  form.onsubmit = async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const value = name => String(fields.get(name) ?? '').trim();
    const codes = name => csv(value(name).toUpperCase());
    const adultAges = csv(value('adults')), childAges = csv(value('children'));
    if (pending && (adultAges.length !== pending.adults || childAges.length !== pending.children)) {
      return message('Укажите возраст каждого путешественника выбранного состава.');
    }
    const roster = adultAges.map(age=>({role:'adult',age})).concat(childAges.map(age=>({role:'child',age})));
    const rooms = csv(value('rooms'));
    if (rooms.length && rooms.length !== roster.length) return message('Укажите номер каждого путешественника.');
    const grouped = new Map();
    if (roster.some(({age}) => !/^\d{1,3}(?:@\d{4}-\d{2}-\d{2})?$|^\d{4}-\d{2}-\d{2}$/.test(age))) {
      return message('Введите число лет или дату в формате ГГГГ-ММ-ДД.');
    }
    const today = new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
    const people = roster.map(({role,age},i)=>{
      const id = (travelers[i]?.role === role ? travelers[i].id : undefined) ?? crypto.randomUUID();
      const room = rooms[i] ?? '1';
      grouped.set(room,[...(grouped.get(room) ?? []),id]);
      const [years, asOf] = age.split('@');
      return { id, role, age: !asOf && age.includes('-') ? {kind:'dob',dateOfBirth:age} : {kind:'age',years:Number(years),asOf:asOf ?? today} };
    });
    const range = (from,to,transform) => value(from) || value(to) ? {min:value(from) ? transform(value(from)) : undefined,max:value(to) ? transform(value(to)) : undefined} : undefined;
    const mode = value('delivery');
    const profile = { ...previous, id:profileId, travelers:people, rooms:[...grouped].map(([id,travelerIds])=>({...oldRooms.find(room=>room.id===id),id,travelerIds})),
      hard:{ ...hard, originIds:codes('origins').length ? codes('origins') : undefined, destinationIds:codes('destinations').length ? codes('destinations') : undefined,
        departureDates:value('from') || value('to') ? {from:value('from') || undefined,to:value('to') || undefined} : undefined,
        nights:range('minNights','maxNights',Number),
        totalBudget:value('budget') ? {amount:value('budget'),currency:value('currency').toUpperCase()} : undefined,
        minHotelStars:value('stars') ? Number(value('stars')) : undefined,
        tripTypes:value('trip') ? [value('trip')] : (hard.tripTypes?.length > 1 ? hard.tripTypes : undefined) },
      preferred:{...preferred,maxFlightStops:fields.has('direct') ? 0 : (preferred.maxFlightStops === 0 ? undefined : preferred.maxFlightStops)},
      notifications:{...notifications,timeZone:value('zone'),mode:mode === 'digest' ? {kind:mode,localTime:value('time')} : {kind:mode}},
      showPotentialOffers:fields.has('potential'),tezFamilyConsent:previous?.tezFamilyConsent ?? false };
    submit.disabled = true;
    try { await save({name:value('name'),enabled:fields.has('enabled'),instantExceptionalDeals:fields.has('exceptional'),profile},settings?.revision ?? null,requestId); }
    catch (error) { message(error.message); }
    finally { submit.disabled = false; }
  };
}
function draftForm() {
  const text = el('textarea',{maxlength:1500,placeholder:'Куда, откуда и кто едет'});
  const consent = el('input',{type:'checkbox'});
  content.replaceChildren(block('Черновик поиска',display('OpenAI получит текст описания и предложит варианты. Возраст и даты рождения можно внести позже.'),
    el('label',{},'Описание поездки',text),el('label',{},consent,'Разрешаю отправить описание в OpenAI'),
    button('Подготовить черновик',async () => {
      if (!consent.checked) return message('Сначала подтвердите согласие.');
      const { choices } = await api('action',{kind:'draft',text:text.value,consent:true});
      if (!choices.length) return message('Параметры не распознаны.');
      content.replaceChildren(block('Выберите состав поездки',...choices.map(choice=>{
        const { adults, children } = choice.draft.pendingParty;
        return button(adults+' взр. · '+children+' дет. · '+choice.rooms+' ном.',()=>editSearch(choice.draft.value,choice));
      })));
    },true)));
}
function keywords(saved) {
  generation++;
  const field = el('textarea',{maxlength:2000},saved.keywords.join(', '));
  const act = words => api('action',{kind:'keywords',id:saved.profile.id,words});
  content.replaceChildren(block('Ключевые слова',display('Слова без учёта регистра, через запятую. Пустой список отключает фильтр для этого поиска.'),
    el('label',{},'Слова и фразы',field),
    row(button('Сгенерировать',async()=>{ field.value=(await act()).words.join(', '); }),
      button('Сохранить',async()=>{ await act(csv(field.value)); await navigate('searches'); },true))));
}
async function listOffers() {
  const id = ++generation;
  const view = el('select',{},...opt([['best','Лучшие'],['recent','Новые'],['favorites','Избранное'],['history','История']],offerView));
  const filter = el('input',{type:'search',placeholder:'Фильтр по тексту и направлению','aria-label':'Фильтр предложений'});
  const cards = el('div',{class:'list'});
  const results = [];
  const selection = (offer, box) => {
    if (box.checked && compareIds.size >= 4) { box.checked=false;return message('Выберите не больше четырёх предложений.'); }
    if (box.checked) compareIds.add(offer.id); else compareIds.delete(offer.id);
    compareButton.disabled=compareIds.size<2;
  };
  const compareButton = button('Сравнить выбранные',async()=>{
    const {text}=await api('action',{kind:'compare',ids:[...compareIds]});
    content.replaceChildren(block('Сравнение',display(text),button('К предложениям',listOffers)));
  });
  compareButton.disabled = compareIds.size < 2;
  function renderCards() {
    const phrase=filter.value.trim().toLocaleLowerCase('ru');
    cards.replaceChildren(...results.filter(offer=>(offer.title+' '+offer.body).toLocaleLowerCase('ru').includes(phrase)).map(offer=>{
      const box=el('input',{type:'checkbox',checked:compareIds.has(offer.id)});
      box.onchange=()=>selection(offer,box);
      let link;
      try { const url=new URL(offer.link); if (url.protocol==='https:' && !url.username && !url.password) link=el('a',{class:'link',href:url.href,target:'_blank',rel:'noopener noreferrer'},'Открыть источник'); }
      catch { /* No source link. */ }
      return el('article',{},el('h3',{},offer.title),display(offer.body),row(link,offerView!=='favorites' ? button('В избранное',async()=>{
        await api('action',{kind:'offer-disposition',id:offer.id,disposition:'favorite',requestId:crypto.randomUUID()});
        message('Добавлено в избранное.');
      }) : null),el('label',{},box,'Выбрать для сравнения'));
    }));
    if (!cards.childElementCount) cards.append(display(phrase?'На этой странице ничего не найдено.':'В этом списке пока нет предложений.'));
  }
  let cursor;
  const more=button('Показать ещё',async()=>load(),false);
  async function load() {
    const page=await api('offers?view='+encodeURIComponent(offerView)+(cursor?'&cursor='+encodeURIComponent(cursor):''));
    if (id !== generation) return;
    results.push(...page.items);
    cursor=page.nextCursor;
    more.hidden=!cursor;
    renderCards();
  }
  more.hidden=true;
  view.setAttribute('aria-label','Список и порядок предложений');
  view.onchange=()=>{ offerView=view.value; listOffers().catch(error=>message(error.message)); };
  filter.oninput=renderCards;
  content.replaceChildren(el('h2',{},'Предложения'),view,filter,compareButton,cards,more);
  await load();
}
tg?.ready();
tg?.expand();
navigation.forEach(btn => { btn.onclick = () => navigate(btn.dataset.tab).catch(error=>message(error.message)); });
navigate(current).catch(error=>message(error.message));
