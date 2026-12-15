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
  if (!home.profiles.length) content.append(display('Поисков пока нет. Создайте первый, чтобы получать подходящие предложения.'));
  for (const saved of home.profiles) {
    content.append(el('article',{},el('h3',{},saved.name),
      display((saved.enabled ? 'Включён' : 'Выключен') + ' · ' + (saved.summary || 'Любые направления')),
      row(button('Изменить',() => editSearch(saved)),button(saved.enabled ? 'Выключить' : 'Включить',async () => {
        await save({...saved,enabled:!saved.enabled},saved.revision,crypto.randomUUID());
      }),home.ai ? button('Ключевые слова',() => keywords(saved)) : null)));
  }
}
function chooseSearch() {
  generation++;
  content.replaceChildren(block('Новый поиск',
    button('Пошагово',() => editSearch(),true),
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
  return field;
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
const plural = (count, forms) => count % 10 === 1 && count % 100 !== 11 ? forms[0]
  : [2,3,4].includes(count % 10) && ![12,13,14].includes(count % 100) ? forms[1] : forms[2];
const flightOnly = profile => profile?.hard.tripTypes?.length === 1 && profile.hard.tripTypes[0] === 'flight';

/** Party counts, child ages or birth dates, and room assignments. */
function partyEditor(form, previous, choice, trip) {
  const people = {
    adults: (previous?.travelers ?? []).filter(person => person.role === 'adult').map(source => ({ source })),
    children: (previous?.travelers ?? []).filter(person => person.role === 'child').map(source => ({ source })),
  };
  if (!people.adults.length && !people.children.length) {
    people.adults = Array.from({ length: Math.max(1, choice?.draft.pendingParty?.adults ?? 2) }, () => ({}));
    people.children = Array.from({ length: choice?.draft.pendingParty?.children ?? 0 }, () => ({}));
  }
  const members = () => [
    ...people.adults.map(row => ({ row, role: 'adult', number: people.adults.indexOf(row) + 1 })),
    ...people.children.map(row => ({ row, role: 'child', number: people.children.indexOf(row) + 1 })),
  ];
  for (const [index, row] of people.children.entries()) {
    if (row.source?.age.kind === 'dob') row.birth = row.source.age.dateOfBirth;
    else if (row.source?.age.kind === 'age') row.years = String(row.source.age.years);
    else if (index === 0 && choice?.childDob) row.birth = choice.childDob;
  }
  const rowOf = traveler => members().find(({ row }) => (row.source?.id ?? row.id) === traveler.id).row;

  const covered = Boolean(previous?.travelers.length)
    && previous.travelers.every(person => previous.rooms.some(room => room.travelerIds.includes(person.id)));
  let count = previous?.rooms.length || choice?.rooms || Math.max(1, Math.floor(people.adults.length / 2));
  let noRooms = flightOnly(previous) && !previous.rooms.length;
  const placement = new Map();
  const assign = () => {
    people.adults.forEach((row, index) => placement.set(row, Math.floor(index * count / people.adults.length) + 1));
    people.children.forEach(row => placement.set(row, 1));
  };
  if (covered) previous.rooms.forEach((room, index) => room.travelerIds.forEach(id => placement.set(rowOf({ id }), index + 1)));
  else if (!noRooms) assign();

  function removeLast(role) {
    placement.delete(people[role].pop());
    if (!noRooms && Array.from({length:count}, (_, index) => index + 1).some(room => ![...placement.values()].includes(room))) {
      count = Math.min(count, people.adults.length);
      assign();
    }
  }

  const party = fieldset(form,'Кто едет');
  const list = el('div',{class:'people'});
  party.append(list);
  const rooms = fieldset(form,'Номера');
  const redraw = () => {
    const stepper = (role, label, min, max) => row(el('span',{class:'count'},label + ': ' + people[role].length),
      button('−',() => { if (people[role].length > min) {
        removeLast(role); redraw();
      } }),
      button('+',() => { if (people[role].length < max) {
        const person = {};
        people[role].push(person); if (!noRooms) placement.set(person, 1); redraw();
      } }));
    list.replaceChildren(stepper('adults','Взрослых',1,12),stepper('children','Детей',0,8),...people.children.map((person, index) => {
      const years = el('input',{type:'number',min:'0',max:'17',value:person.years ?? '',placeholder:'например, 7'});
      const birth = el('input',{type:'date',value:person.birth ?? ''});
      years.oninput = () => { person.years = years.value; if (years.value) birth.value = person.birth = ''; };
      birth.oninput = () => { person.birth = birth.value; if (birth.value) years.value = person.years = ''; };
      return el('div',{class:'person'},el('b',{},'Ребёнок ' + (index + 1)),
        el('div',{class:'columns'},el('label',{},'Сколько лет сейчас',years),
          el('label',{},'или дата рождения',birth)));
    }));
    const flight = trip.value === 'flight';
    if (!flight && noRooms) { noRooms = false; assign(); }
    const counts = el('select',{'aria-label':'Сколько номеров'});
    counts.append(...opt(Array.from({ length: Math.max(people.adults.length, count) }, (_, i) => [String(i + 1), String(i + 1) + ' ' + plural(i + 1,['номер','номера','номеров'])]), String(count)));
    counts.onchange = () => { count = Number(counts.value); noRooms = false; assign(); redraw(); };
    const none = el('input',{type:'checkbox',checked:noRooms});
    none.onchange = () => { noRooms = none.checked; if (!noRooms && !placement.size) assign(); redraw(); };
    rooms.replaceChildren(el('label',{},'Сколько номеров',counts),
      ...(count > 1 && !noRooms ? [el('div',{class:'columns'},...members().map(({ row, role, number }) => {
        const seat = el('select',{'aria-label':'Номер: ' + (role === 'adult' ? 'взрослый ' : 'ребёнок ') + number});
        seat.append(...opt(Array.from({ length: count }, (_, i) => [String(i + 1), 'Номер ' + (i + 1)]), String(placement.get(row) ?? 1)));
        seat.onchange = () => placement.set(row, Number(seat.value));
        return el('label',{},(role === 'adult' ? 'Взрослый ' : 'Ребёнок ') + number,seat);
      }))] : []),
      ...(flight ? [el('label',{},none,'Без номеров: это поиск только перелёта')] : []));
  };
  redraw();
  trip.addEventListener('change',redraw);

  return { read(zone) {
    const today = new Date().toLocaleDateString('sv-SE',{timeZone:zone || 'Europe/Moscow'});
    const travelers = members().map(({ row: person, role, number }) => {
      person.id ??= crypto.randomUUID();
      const original = person.source?.age;
      const years = (person.years ?? '').trim(), birth = (person.birth ?? '').trim();
      // Untouched inputs keep the saved age exactly, including its as-of date.
      const kept = original && (original.kind === 'dob' ? original.dateOfBirth === birth && !years
        : original.kind === 'age' ? String(original.years) === years && !birth : !years && !birth);
      const age = role === 'adult' ? original ?? { kind:'unknown' } : kept ? original : birth ? { kind:'dob', dateOfBirth:birth }
        : years ? { kind:'age', years:Number(years), asOf:today } : { kind:'unknown' };
      if (role === 'child' && age.kind === 'unknown') throw new Error('Укажите возраст или дату рождения ребёнка ' + number + '.');
      return { id:person.source?.id ?? person.id, role, age };
    });
    const kept = covered && !noRooms && previous.rooms.length === count && previous.rooms.every((room, index) => {
      const seated = travelers.filter(person => placement.get(rowOf(person)) === index + 1).map(person => person.id);
      return room.travelerIds.length === seated.length && room.travelerIds.every(id => seated.includes(id));
    });
    const assigned = kept ? previous.rooms : noRooms ? [] : Array.from({ length: count }, (_, index) => ({
      id:previous?.rooms.length === count ? previous.rooms[index].id : String(index + 1),
      travelerIds:travelers.filter(person => placement.get(rowOf(person)) === index + 1).map(person => person.id),
    }));
    if (assigned.some(room => !room.travelerIds.length)) throw new Error('В каждом номере должен быть хотя бы один человек.');

    return { travelers, rooms: assigned };
  } };
}

function editSearch(settings, choice) {
  generation++;
  const previous = settings?.profile;
  const hard = previous?.hard ?? {};
  const preferred = previous?.preferred ?? {};
  const notifications = previous?.notifications;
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
  const trip = select(where,'Тип поездки','trip',[['','Любой'],['package','Тур'],['flight','Перелёт'],['hotel','Отель']],
    hard.tripTypes?.length === 1 ? hard.tripTypes[0] : '');
  checkbox(where,'Предпочитать прямой рейс','direct',preferred.maxFlightStops === 0);
  const party = partyEditor(form,previous,choice,trip);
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
    const range = (from,to,transform) => value(from) || value(to) ? {min:value(from) ? transform(value(from)) : undefined,max:value(to) ? transform(value(to)) : undefined} : undefined;
    const mode = value('delivery');
    submit.disabled = true;
    try {
      const partyValue = party.read(value('zone'));
      const profile = { ...previous, id:profileId, travelers:partyValue.travelers, rooms:partyValue.rooms,
        hard:{ ...hard, originIds:codes('origins').length ? codes('origins') : undefined, destinationIds:codes('destinations').length ? codes('destinations') : undefined,
          departureDates:value('from') || value('to') ? {from:value('from') || undefined,to:value('to') || undefined} : undefined,
          nights:range('minNights','maxNights',Number),
          totalBudget:value('budget') ? {amount:value('budget'),currency:value('currency').toUpperCase()} : undefined,
          minHotelStars:value('stars') ? Number(value('stars')) : undefined,
          tripTypes:value('trip') ? [value('trip')] : (hard.tripTypes?.length > 1 ? hard.tripTypes : undefined) },
        preferred:{...preferred,maxFlightStops:fields.has('direct') ? 0 : (preferred.maxFlightStops === 0 ? undefined : preferred.maxFlightStops)},
        notifications:{...notifications,timeZone:value('zone'),mode:mode === 'digest' ? {kind:mode,localTime:value('time')} : {kind:mode}},
        showPotentialOffers:fields.has('potential'),tezFamilyConsent:previous?.tezFamilyConsent ?? false };
      await save({name:value('name'),enabled:fields.has('enabled'),instantExceptionalDeals:fields.has('exceptional'),profile},settings?.revision ?? null,requestId);
    }
    catch (error) { message(error.message); }
    finally { submit.disabled = false; }
  };
}
function draftForm() {
  const id = ++generation;
  const text = el('textarea',{maxlength:1500,placeholder:'Например: две недели в Таиланде в марте, из Москвы, двое взрослых и ребёнок 7 лет'});
  content.replaceChildren(block('Новый поиск',
    display('Опишите поездку своими словами — из описания соберётся черновик. Возраст и даты рождения удобнее указать в форме.'),
    el('label',{},'Описание поездки',text),
    button('Подготовить черновик',async () => {
      const { choices } = await api('action',{kind:'draft',text:text.value.trim()});
      if (id !== generation) return;
      if (!choices.length) return message('Параметры не распознаны. Опишите поездку другими словами или заполните поиск пошагово.');
      content.replaceChildren(block('Кто едет? Выберите вариант — возраст детей уточним в форме.',...choices.map(choice=>{
        const { adults, children } = choice.draft.pendingParty;
        return button(adults + ' ' + plural(adults,['взрослый','взрослых','взрослых'])
          + (children ? ', ' + children + ' ' + plural(children,['ребёнок','ребёнка','детей']) : '')
          + ' · ' + choice.rooms + ' ' + plural(choice.rooms,['номер','номера','номеров']),()=>editSearch(choice.draft.value,choice));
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
