'use strict';
const tg = window.Telegram?.WebApp;
const status = document.querySelector('#status');
const content = document.querySelector('#content');
const navigation = [...document.querySelectorAll('[data-tab]')];
let home;
let current = 'home';
let offerView = 'best';
let offerProfile = '';
let compareIds = new Set();
let generation = 0;
let editor;
let draftKey;
let readRequest;
let reportQuery = {family:'daily',days:'30',filter:'all',profile:''};
const pendingDraft = () => JSON.parse(localStorage.getItem(draftKey) ?? 'null');
function persistDraft(value) {
  if (value) localStorage.setItem(draftKey, JSON.stringify(value));
  else localStorage.removeItem(draftKey);
  if (value) tg?.enableClosingConfirmation?.();
  else tg?.disableClosingConfirmation?.();
}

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
async function api(path, action, signal) {
  if (!tg?.initData) throw new Error('Откройте приложение из личного чата с ботом.');
  const response = await fetch('/api/' + path,{method:action ? 'POST' : 'GET',cache:'no-store',signal,
    headers:{Authorization:'tma ' + tg.initData,...(action ? {'Content-Type':'application/json'} : {})},
    body:action ? JSON.stringify(action) : undefined});
  if (response.status === 401) {
    generation++;
    readRequest?.abort();
    home = editor = undefined;
    compareIds.clear();
    content.replaceChildren();
    message('Откройте приложение из личного чата с ботом заново.');
  }
  if (!response.ok) throw Object.assign(new Error(({400:'Проверьте введённые параметры.',401:'Откройте приложение из личного чата с ботом заново.',
    409:'Данные изменились. Откройте список и повторите действие.',410:'Диалог истёк. Откройте поиск заново.',429:'Подождите несколько секунд и попробуйте снова.'})[response.status]
    ?? 'Действие сейчас недоступно.'),{status:response.status});
  return response.json();
}
async function read(path) {
  readRequest?.abort();
  const request = new AbortController();
  readRequest = request;
  try { return await api(path,undefined,request.signal); }
  catch (error) { if (!request.signal.aborted) throw error; }
  finally { if (readRequest === request) readRequest = undefined; }
}
function summary() {
  const count = item => item.total + (item.more ? '+' : '');
  return block('Сводка',
    display('Активные поиски: ' + home.active),
    display('Каналы мониторинга: ' + home.sources),
    display('Лучшие предложения: ' + count(home.best) + ' · Избранное: ' + count(home.favorites)),
    pendingDraft() ? button('Продолжить несохранённый поиск',() => navigate('searches')) : null,
    button('Лучшие предложения',() => navigate('offers')));
}
async function navigate(tab) {
  current = tab;
  const id = ++generation;
  navigation.forEach(btn => btn.dataset.tab === tab ? btn.setAttribute('aria-current','page') : btn.removeAttribute('aria-current'));
  const snapshot = await read('home');
  if (!snapshot || id !== generation) return;
  home = snapshot;
  const enabled = new Set(home.profiles.filter(saved=>saved.enabled).map(saved=>saved.profile.id));
  if (!enabled.has(offerProfile)) offerProfile = '';
  if (!enabled.has(reportQuery.profile)) reportQuery.profile = '';
  draftKey = 'trip-watcher:draft:' + home.owner;
  const draft = pendingDraft();
  const draftProfile = draft?.settings?.revision && draft.settings.profile.id;
  if (draftProfile && home.profiles.length < 100 && !home.profiles.some(saved=>saved.profile.id===draftProfile)) persistDraft(null);
  else if (draft) tg?.enableClosingConfirmation?.();
  editor = undefined;
  message(home.monitoring ? 'Мониторинг запущен' : 'Мониторинг пока не запущен');
  if (tab === 'home') return listSearches(true);
  if (tab === 'searches') return listSearches();
  if (tab === 'offers') return listOffers();
  return showReport();
}
async function channels(notice = '', cursor) {
  const id = ++generation;
  const page = await read('channels' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
  if (!page || id !== generation) return;
  const save = async (change, text) => {
    if (!confirm(text)) return;
    const result = await api('action',{...change,requestId:crypto.randomUUID()});
    if (id === generation) await channels(result.message || 'Список каналов сохранён.');
  };
  const input = el('input',{type:'text',placeholder:'@channel или https://t.me/channel',maxlength:512,autocapitalize:'none'});
  content.replaceChildren(block('Каналы мониторинга',
    notice ? display(notice) : null,
    display('Общие для всех поисков. AI-разбор доступен только для разрешённых публичных каналов.'),
    el('label',{},'Канал Telegram',input),
    button('Добавить канал',() => {
      const locator = input.value.trim();
      if (!locator) return message('Укажите @имя или ссылку на канал.');
      return save({kind:'add-source',locator},'Добавить канал ' + locator + '?');
    },true),
    !page.items.length ? display('Каналов пока нет.') : null,
    ...page.items.map(source => {
      const ref = {id:source.id,expectedRevision:source.revision};
      const label = source.enabled ? 'Выключить' : 'Включить';
      return block(source.locator,display(source.enabled ? 'Включён' : 'Выключен'),
        row(button(label,()=>save({kind:'set-source-enabled',...ref,enabled:!source.enabled},label + ' мониторинг ' + source.locator + '?')),
          button('Удалить',()=>save({kind:'remove-source',...ref},'Удалить канал ' + source.locator + ' из мониторинга?'))));
    }),
    page.nextCursor ? button('Следующие каналы',()=>channels('',page.nextCursor)) : null,
    button('К поездкам',()=>navigate(current))));
}
async function showReport() {
  const id = ++generation;
  const query = new URLSearchParams(reportQuery);
  if (!reportQuery.profile) query.delete('profile');
  const result = await read('reports?' + query);
  if (!result || id !== generation) return;
  const controls = el('div',{class:'columns'});
  for (const [key,label,values] of [['family','Отчёт',Object.entries(result.families)],
    ['days','Период',reportQuery.family === 'daily' ? [['1','1 день']] : reportQuery.family === 'weekly' ? [['7','7 дней']] : [['7','7 дней'],['30','30 дней'],['90','90 дней']]],
    ['filter','Тип',Object.entries(result.filters)],['profile','Поездка',[['','Все поездки'],
      ...home.profiles.filter(saved=>saved.enabled).map(saved=>[saved.profile.id,saved.name])]]]) {
    const fixed = key === 'days' && ['daily','weekly'].includes(reportQuery.family);
    const control = select(controls,label,key,values,fixed ? values[0][0] : reportQuery[key]);
    control.disabled = fixed;
    control.onchange = () => { reportQuery[key] = control.value; showReport().catch(error=>message(error.message)); };
  }
  const highlight = result.highlight;
  content.replaceChildren(block('Отчёты',controls,
    highlight ? el('div',{class:'report-highlight'},el('span',{},'Самая выгодная неделя'),
      el('strong',{},highlight.week+' · '+highlight.amount),el('span',{},highlight.unit),
      highlight.difference ? el('span',{},'На '+highlight.difference+' дешевле недели с '+highlight.firstWeek) : null) : null,
    result.image ? el('img',{class:'report',src:'data:image/png;base64,'+result.image,alt:'Графики и таблицы отчёта'}) : null,
    el('details',{},el('summary',{},'Текст отчёта'),display(result.text))),block('Расходы',display(result.costs)));
}
const dayWords = value => new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',timeZone:'UTC'}).format(new Date(value));
const price = (amount,currency) => new Intl.NumberFormat('ru-RU',{style:'currency',currency,maximumFractionDigits:2,minimumFractionDigits:0}).format(amount);
const sourceStatus = (name,text,ready) => el('div',{class:'source-status'},el('span',{},name),
  el('span',{class:'badge '+(ready ? 'good' : 'limited')},text));
function listSearches(onHome = false) {
  const resume = pendingDraft();
  content.replaceChildren(el('h2',{},'Мои поездки'),button('Создать поиск',chooseSearch,true));
  content.append(button('Каналы мониторинга · ' + home.sources,()=>channels()));
  if (resume) content.append(row(button('Продолжить черновик',async () => {
    if (resume.kind === 'description') return draftForm(resume.text, resume);
    if (resume.settings?.revision) {
      const id = generation;
      const live = await api('profile?id='+encodeURIComponent(resume.settings.profile.id));
      if (id !== generation) return;
      if (!live) { persistDraft(null); await navigate('searches'); return message('Поиск удалён, черновик очищен.'); }
      if (live.revision !== resume.settings.revision) return message('Поиск изменился. Черновик не может перезаписать новую версию; удалите его, чтобы начать с актуальных данных.');
    }
    if (resume.kind === 'review') return reviewSearch(resume);
    editSearch(resume.settings, resume.choice, resume);
  }),
  button('Удалить черновик',() => { if (confirm('Удалить несохранённый черновик?')) { persistDraft(null); listSearches(onHome); } })));
  if (!home.profiles.length) content.append(display('Поисков пока нет. Создайте первый, чтобы получать подходящие предложения.'));
  for (const saved of home.profiles) {
    const { profile, facts, tez } = saved;
    const adults = profile.travelers.filter(person=>person.role==='adult').length;
    const primaryPrice = facts?.familyMinima[0] ?? facts?.sourceMinima[0];
    const [amount,unit] = primaryPrice?.split(' · ') ?? [];
    const telegram = saved.enabled && home.monitoring && home.sources > 0;
    content.append(el('article',{class:'trip-card'},el('div',{class:'trip-title'},el('h3',{},saved.name),
      el('span',{class:'badge '+(saved.enabled ? 'good' : 'limited')},saved.enabled ? 'Включён' : 'Выключен')),
      display([saved.summary || 'Любые направления',saved.dates].filter(Boolean).join(' · ')),
      profile.intent ? display([profile.intent.summary,
        profile.intent.places.map(place=>[place.country,place.region,place.area].filter(Boolean).join(', ')).join('; '),
        profile.intent.must.length ? 'Обязательно: ' + profile.intent.must.join('; ') : '',
        profile.intent.prefer.length ? 'Желательно: ' + profile.intent.prefer.join('; ') : ''].filter(Boolean).join('\n')) : null,
      display(personCount(adults,profile.travelers.length-adults) + ' · ' + profile.rooms.length + ' ном.'),
      facts ? el('div',{class:'columns trip-stats'},
        el('div',{},el('span',{},'Найдено'),el('strong',{},String(facts.found)),el('span',{},'Требуют уточнения: '+facts.indicative)),
        el('div',{},el('span',{},facts.familyMinima.length ? 'Минимум на состав' : 'Минимум источника'),
          el('strong',{class:'trip-price'},amount?.replace(/ RUB$/u,' ₽') ?? '—'),unit ? el('span',{},unit) : null)) : null,
      !facts?.familyMinima.length ? el('p',{class:'muted'},'Полной цены на весь состав пока нет') : null,
      sourceStatus('Telegram',telegram ? 'Работает' : !saved.enabled ? 'Поиск выключен' : home.monitoring ? 'Нет каналов' : 'Не запущен',telegram),
      sourceStatus('TEZ TOUR',tez.status,tez.ready),
      tez.placement ? el('p',{class:'muted'},tez.placement) : null,
      tez.minimum ? el('div',{class:'tez-minimum'},el('strong',{},price(tez.minimum.amount,tez.minimum.currency)),
        display('Ориентир '+tez.minimum.party+' · заезд '+dayWords(tez.minimum.date)+'\n'+tez.minimum.terms)) : null,
      row(saved.enabled ? button('Предложения',() => { offerProfile=profile.id; offerView='best'; compareIds.clear(); return navigate('offers'); }) : null,
        button('Изменить',() => editSearch(saved)),
        home.ai ? button('Уточнить словами',() => draftForm('',{profileId:profile.id})) : null),
      el('details',{class:'trip-more'},el('summary',{},'Ещё'),row(button(saved.enabled ? 'Выключить' : 'Включить',async () => {
        await save({...saved,enabled:!saved.enabled},saved.revision,crypto.randomUUID());
      }),home.ai ? button('Ключевые слова',() => keywords(saved)) : null, button('Удалить',async () => {
        if (!confirm('Удалить поиск «' + saved.name + '»?')) return;
        await api('action',{kind:'delete-profile',id:saved.profile.id,expectedRevision:saved.revision,requestId:crypto.randomUUID()});
        if (pendingDraft()?.settings?.profile.id === saved.profile.id) persistDraft(null);
        await navigate('searches');
      })),facts?.familyMinima.length || facts?.sourceMinima.length ? el('div',{class:'trip-price-details'},
        ...[...facts.familyMinima,...facts.sourceMinima].map(display)) : null,
      saved.sourceResults ? el('details',{},el('summary',{},'Подробнее об источниках'),display(saved.sourceResults)) : null)));
  }
  if (onHome) content.append(summary());
}
function chooseSearch() {
  if (home.ai) return draftForm();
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
const csv = value => value.split(',').map(item=>item.trim()).filter(Boolean);
async function save(settings, expectedRevision, requestId) {
  const { name, enabled, instantExceptionalDeals, profile } = settings;
  await api('action',{kind:'save-profile',value:{name,enabled,instantExceptionalDeals,profile},expectedRevision,requestId});
  await navigate('searches');
}
const plural = (count, forms) => count % 10 === 1 && count % 100 !== 11 ? forms[0]
  : [2,3,4].includes(count % 10) && ![12,13,14].includes(count % 100) ? forms[1] : forms[2];
const flightOnly = profile => profile?.hard.tripTypes?.length === 1 && profile.hard.tripTypes[0] === 'flight';

function panel(form, title, ...items) {
  const caption = el('span',{class:'muted'});
  const body = el('div',{class:'panel-body'},...items);
  form.append(el('details',{},el('summary',{},title,caption),body));
  return { body, caption };
}

const personCount = (adults, children) => [
  adults ? adults + ' ' + plural(adults,['взрослый','взрослых','взрослых']) : '',
  children === 1 ? 'ребёнок' : children ? children + ' ' + plural(children,['ребёнок','ребёнка','детей']) : '',
].filter(Boolean).join(' и ');

/** Party counts, child ages or birth dates, and room assignments. */
function partyEditor(form, caption, previous, choice, trip, restored) {
  const people = restored?.people ?? {
    adults: (previous?.travelers ?? []).filter(person => person.role === 'adult').map(source => ({ source })),
    children: (previous?.travelers ?? []).filter(person => person.role === 'child').map(source => ({ source })),
  };
  if (!people.adults.length && !people.children.length) {
    people.adults = Array.from({ length: Math.max(1, choice?.draft.pendingParty?.adults ?? 2) }, () => ({}));
    people.children = Array.from({ length: choice?.draft.pendingParty?.children ?? 0 }, (_, index) =>
      ({ infant:index < (choice?.infants ?? 0), birth:index === 0 ? choice?.childDob : undefined }));
  }
  const members = () => [
    ...people.adults.map(row => ({ row, role: 'adult', number: people.adults.indexOf(row) + 1 })),
    ...people.children.map(row => ({ row, role: 'child', number: people.children.indexOf(row) + 1 })),
  ];
  for (const row of restored ? [] : people.children) {
    if (row.source?.age.kind === 'dob') row.birth = row.source.age.dateOfBirth;
    else if (row.source?.age.kind === 'age') row.years = String(row.source.age.years);
  }
  const rowOf = id => members().find(({ row }) => (row.source?.id ?? row.id) === id).row;

  const covered = Boolean(previous?.travelers.length)
    && previous.travelers.every(person => previous.rooms.some(room => room.travelerIds.includes(person.id)));
  let count = restored?.count ?? (choice?.rooms || previous?.rooms.length || Math.max(1, Math.ceil(people.adults.length / 2)));
  let noRooms = restored?.noRooms ?? (flightOnly(previous) && !previous.rooms.length);
  let manual = restored?.manual ?? (covered || Boolean(choice?.rooms));
  const placement = new Map();
  const assign = () => {
    people.adults.forEach((row, index) => placement.set(row, Math.floor(index * count / people.adults.length) + 1));
    people.children.forEach(row => placement.set(row, 1));
  };
  if (restored) members().forEach(({ row },index) => {
    const room = restored.placement[index];
    if (room != null) placement.set(row,room);
  });
  else if (covered && count === previous.rooms.length) previous.rooms.forEach((room, index) => room.travelerIds.forEach(id => placement.set(rowOf(id), index + 1)));
  else if (!noRooms) assign();

  function removeLast(role) {
    placement.delete(people[role].pop());
    if (noRooms) return;
    if (!manual && role === 'adults') {
      count = Math.ceil(people.adults.length / 2); assign();
    } else {
      const occupied = [...new Set(placement.values())].sort((a,b) => a-b);
      count = occupied.length;
      for (const [person, room] of placement) placement.set(person,occupied.indexOf(room)+1);
    }
  }

  const list = el('div',{class:'people'});
  const roomFacts = display('');
  const { body:rooms } = panel(form,'Изменить расселение');
  form.prepend(list,roomFacts);
  const showRooms = () => {
    roomFacts.textContent = noRooms ? 'Без номеров' : Array.from({length:count}, (_, i) =>
      'Номер ' + (i + 1) + ' · ' + personCount(...['adults','children'].map(role =>
        people[role].filter(person => placement.get(person) === i + 1).length))).join('\n');
    caption.textContent = personCount(people.adults.length, people.children.length) + '\n' + roomFacts.textContent;
  };
  const redraw = () => {
    const stepper = (role, label, min, max) => row(el('span',{class:'count'},label + ': ' + people[role].length),
      button('−',() => { if (people[role].length > min) {
        removeLast(role); redraw(); editor?.();
      } }),
      button('+',() => { if (people[role].length < max) {
        const person = {};
        people[role].push(person);
        if (!noRooms && role === 'adults' && !manual) { count = Math.ceil(people.adults.length / 2); assign(); }
        else if (!noRooms) placement.set(person, 1);
        redraw(); editor?.();
      } }));
    list.replaceChildren(stepper('adults','Взрослых',1,12),stepper('children','Детей',0,8),...people.children.map((person, index) => {
      const years = el('input',{type:'number',min:'0',max:'17',value:person.years ?? '',placeholder:'например, 7'});
      const birth = el('input',{type:'date',value:person.birth ?? ''});
      years.oninput = () => { person.years = years.value; if (years.value) birth.value = person.birth = ''; };
      birth.oninput = () => { person.birth = birth.value; if (birth.value) years.value = person.years = ''; };
      return el('details',{class:'person',open:person.infant && !person.years && !person.birth},
        el('summary',{},person.infant ? 'Младенец · укажите возраст или дату рождения' : 'Ребёнок ' + (index + 1) + ' · возраст'),
        el('div',{class:'columns'},el('label',{},'Сколько лет сейчас',years),
          el('label',{},'или дата рождения',birth)));
    }));
    const flight = trip.value === 'flight';
    if (!flight && noRooms) { noRooms = false; assign(); }
    showRooms();
    const counts = el('select',{'aria-label':'Сколько номеров'});
    counts.append(...opt(Array.from({ length: Math.max(people.adults.length, count) }, (_, i) => [String(i + 1), String(i + 1) + ' ' + plural(i + 1,['номер','номера','номеров'])]), String(count)));
    counts.onchange = () => { count = Number(counts.value); noRooms = false; manual = true; assign(); redraw(); editor?.(); };
    const none = el('input',{type:'checkbox',checked:noRooms});
    none.onchange = () => { noRooms = none.checked; if (!noRooms && !placement.size) assign(); redraw(); editor?.(); };
    rooms.replaceChildren(el('label',{},'Сколько номеров',counts),
      ...(count > 1 && !noRooms ? [el('div',{class:'columns'},...members().map(({ row, role, number }) => {
        const seat = el('select',{'aria-label':'Номер: ' + (role === 'adult' ? 'взрослый ' : 'ребёнок ') + number});
        seat.append(...opt(Array.from({ length: count }, (_, i) => [String(i + 1), 'Номер ' + (i + 1)]), String(placement.get(row) ?? 1)));
        seat.onchange = () => { placement.set(row, Number(seat.value)); manual = true; showRooms(); editor?.(); };
        return el('label',{},(role === 'adult' ? 'Взрослый ' : 'Ребёнок ') + number,seat);
      }))] : []),
      ...(flight ? [el('label',{},none,'Без номеров: это поиск только перелёта')] : []));
  };
  redraw();
  trip.addEventListener('change',redraw);

  return { roomFacts, snapshot: () => ({ people, count, noRooms, manual, placement: members().map(({row}) => placement.get(row)) }), read(zone) {
    const today = new Date().toLocaleDateString('sv-SE',{timeZone:zone || 'Europe/Moscow'});
    const travelers = members().map(({ row: person, role }) => {
      person.id ??= crypto.randomUUID();
      const original = person.source?.age;
      const years = (person.years ?? '').trim(), birth = (person.birth ?? '').trim();
      if (person.infant && !years && !birth) throw new Error('Укажите возраст или дату рождения младенца.');
      // Untouched inputs keep the saved age exactly, including its as-of date.
      const kept = original && (original.kind === 'dob' ? original.dateOfBirth === birth && !years
        : original.kind === 'age' ? String(original.years) === years && !birth : !years && !birth);
      const age = role === 'adult' ? original ?? { kind:'unknown' } : kept ? original : birth ? { kind:'dob', dateOfBirth:birth }
        : years ? { kind:'age', years:Number(years), asOf:today } : { kind:'unknown' };
      return { id:person.source?.id ?? person.id, role, age };
    });
    const used = new Set(previous.rooms.map(room => room.id));
    const assigned = noRooms ? [] : Array.from({ length: count }, (_, index) => {
      let next = index + 1;
      while (used.has(String(next))) next++;
      const id = previous.rooms[index]?.id ?? String(next);
      used.add(id);
      return { id, travelerIds:travelers.filter(person => placement.get(rowOf(person.id)) === index + 1).map(person => person.id) };
    });
    if (assigned.some(room => !room.travelerIds.length)) throw new Error('В каждом номере должен быть хотя бы один человек.');

    return { travelers, rooms: assigned };
  } };
}

function editSearch(settings, choice, restored) {
  const pending = pendingDraft();
  if (!restored && pending && !(choice && ['description','review'].includes(pending.kind)) && !confirm('Заменить несохранённый черновик?')) return;
  const id = ++generation;
  const { profile:previous } = settings ?? home.searchDefaults;
  const { hard, preferred, notifications } = previous;
  const form = el('form');
  let requestId = restored?.requestId ?? crypto.randomUUID();
  const profileId = restored?.profileId ?? (settings ? previous.id : crypto.randomUUID());
  const submit = el('button',{class:'primary',type:'submit'},settings?.revision ? 'Сохранить поиск' : 'Начать поиск');
  const route = display('');
  form.append(submit,route);
  const known = new Map(home.places.map(place => [place.id,place]));
  const placeName = id => known.get(id)?.name ?? id;
  const placeIds = text => [...new Set(csv(text).map(entry => {
    const label = entry.toLocaleLowerCase('ru').replaceAll('ё','е').replace(/\s+/g,' ');
    const resolved = home.places.find(place => place.name.toLocaleLowerCase('ru') === label
      || place.aliases.includes(label) || place.id === entry);
    if (!resolved) throw new Error('Не удалось узнать место «' + entry + '». Проверьте название.');
    return resolved.id;
  }))];
  const routeFields = el('div',{class:'columns route-fields'});
  form.append(routeFields);
  const origins = panel(routeFields,'Откуда');
  const destinations = panel(routeFields,'Куда');
  let originAirports = restored ? restored.originAirports : hard.originAirports;
  const selected = new Set(restored?.origins ?? hard.originIds ?? []);
  const other = panel(origins.body,'Другой город');
  const otherCity = control(other.body,'Название города','otherCity','',{placeholder:'Например, Казань'});
  const originList = el('div',{class:'panel-body'});
  origins.body.prepend(originList);
  const destination = control(destinations.body,'Страна или город','destinations',hard.destinationIds?.map(placeName).join(', '),
    {placeholder:'Например, Таиланд или Пхукет'});
  if (previous.intent) {
    destination.readOnly = true;
    destinations.body.append(display('Направление связано с описанием. Измените его через «Уточнить словами».'));
  }
  const updateRoute = () => {
    origins.caption.textContent = [...selected].map(placeName).join(', ') || originAirports?.join(', ') || 'Любой город';
    destinations.caption.textContent = previous.intent?.places.map(p=>[p.country,p.region,p.area].filter(Boolean).join(' · ')).join(' или ')
      || destination.value.trim() || hard.destinationAirports?.join(', ') || 'Любое направление';
    route.textContent = origins.caption.textContent + ' → ' + destinations.caption.textContent;
  };
  const drawOrigins = () => {
    originList.replaceChildren(...[...new Set(['LED','MOW',...selected])].map(id => {
      const box = el('input',{type:'checkbox',checked:selected.has(id)});
      box.onchange = () => { if (box.checked) selected.add(id); else selected.delete(id); updateRoute(); };
      return el('label',{},box,placeName(id));
    }),button('Очистить',() => { selected.clear(); originAirports = undefined; otherCity.value = ''; drawOrigins(); editor?.(); }));
    updateRoute();
  };
  other.body.append(button('Добавить город',() => {
    for (const city of placeIds(otherCity.value)) selected.add(city);
    otherCity.value = '';
    drawOrigins();
    editor?.();
  }));
  destination.oninput = updateRoute;
  drawOrigins();
  const dates = panel(form,'Даты вылета');
  const from = control(dates.body,'Вылет с','from',hard.departureDates?.from,{type:'date'});
  const to = control(dates.body,'Вылет по','to',hard.departureDates?.to,{type:'date'});
  const nights = panel(form,'Ночи');
  const min = control(nights.body,'Минимум ночей','minNights',hard.nights?.min,{type:'number',min:1,max:90});
  const max = control(nights.body,'Максимум ночей','maxNights',hard.nights?.max,{type:'number',min:1,max:90});
  const budget = panel(form,'Бюджет на всех');
  const amount = control(budget.body,'Максимальная сумма','budget',hard.totalBudget?.amount,{type:'number',min:1,step:'0.01'});
  const currency = control(budget.body,'Валюта','currency',hard.totalBudget?.currency ?? 'RUB',{maxlength:3});
  const updateFacts = () => {
    const day = value => value.split('-').reverse().join('.');
    const range = (a,b) => a && b ? (a === b ? a : a + ' — ' + b) : a ? 'от ' + a : b ? 'до ' + b : 'Любые';
    dates.caption.textContent = range(day(from.value),day(to.value));
    nights.caption.textContent = range(min.value,max.value);
    budget.caption.textContent = amount.value ? amount.value + ' ' + currency.value.toUpperCase() : 'Любой';
  };
  for (const field of [from,to,min,max,amount,currency]) field.oninput = updateFacts;
  updateFacts();
  const people = panel(form,'Кто едет');
  const additional = panel(form,'Дополнительно');
  control(additional.body,'Название','name',settings?.name ?? '',{maxlength:80});
  control(additional.body,'Минимум звёзд отеля','stars',hard.minHotelStars,{type:'number',min:1,max:5});
  const trip = select(additional.body,'Тип поездки','trip',[['','Любой'],['package','Тур'],['flight','Перелёт'],['hotel','Отель']],
    hard.tripTypes?.length === 1 ? hard.tripTypes[0] : '');
  if (restored) trip.value = restored.fields.trip;
  checkbox(additional.body,'Предпочитать прямой рейс','direct',preferred.maxFlightStops === 0);
  checkbox(additional.body,'Разрешить передачу даты рождения ребёнка в TEZ TOUR для цены на семью (необязательно)', 'tezConsent', previous.tezFamilyConsent === true);
  const party = partyEditor(people.body,people.caption,previous,choice,trip,restored?.party);
  const alerts = panel(additional.body,'Настройки уведомлений').body;
  const delivery = select(alerts,'Когда присылать','delivery',[['instant','Сразу'],['digest','Ежедневная сводка'],['off','Не присылать']],notifications.mode.kind);
  const time = control(alerts,'Время сводки','time',notifications.mode.localTime ?? '09:00',{type:'time'});
  const timeVisibility = () => { time.parentElement.hidden = delivery.value !== 'digest'; };
  delivery.onchange = timeVisibility;
  timeVisibility();
  checkbox(alerts,'Присылать варианты без итоговой цены на всех или с неподтверждённым районом на нужном курорте','potential',previous.showPotentialOffers ?? false);
  const named = () => [...form.querySelectorAll('[name]')];
  if (restored) for (const field of named()) {
    const saved = restored.fields[field.name];
    if (field.type === 'checkbox') field.checked = saved;
    else field.value = saved;
  }
  const incompatible = () => {
    nights.body.parentElement.hidden = trip.value === 'flight';
    origins.body.parentElement.hidden = trip.value === 'hotel';
    for (const [name, disabled] of [['stars', trip.value === 'flight'], ['direct', trip.value === 'hotel']]) {
      const field = form.elements[name];
      field.disabled = disabled;
      field.parentElement.hidden = disabled;
    }
  };
  trip.addEventListener('change',() => {
    incompatible();
    if (trip.value === 'flight') { form.elements.stars.value = ''; min.value = ''; max.value = ''; updateFacts(); }
    if (trip.value === 'hotel') { form.elements.direct.checked = false; selected.clear(); originAirports = undefined; drawOrigins(); }
    editor?.();
  });
  incompatible();
  updateFacts();
  updateRoute();
  timeVisibility();
  const snapshot = () => ({ kind:'editor',settings,choice,requestId,profileId,originAirports,origins:[...selected],party:party.snapshot(),
    fields:Object.fromEntries(named().map(field => [field.name,field.type === 'checkbox' ? field.checked : field.value])) });
  editor = () => { requestId = crypto.randomUUID(); persistDraft(snapshot()); };
  form.addEventListener('input',editor);
  if (choice || restored) persistDraft(snapshot());
  form.append(button('К поездкам (сохранить черновик)',()=>{ editor(); return navigate('searches'); }));
  if (home.ai && (settings?.revision || choice?.continuation)) form.append(button('Уточнить словами',() => {
    if (!confirm('Диалог начнётся с последней сохранённой версии диалога или поиска. Несохранённые ручные изменения не перейдут в него. Продолжить?')) return;
    persistDraft(null);
    draftForm('',{continuation:choice?.continuation,profileId:settings?.revision ? profileId : undefined});
  }));
  content.replaceChildren(...[el('h2',{},settings?.name || 'Новый поиск'),
    previous.intent ? block('Описание',display([previous.intent.summary,
      previous.intent.places.map(place=>[place.country,place.region,place.area].filter(Boolean).join(', ')).join('; '),
      previous.intent.must.length ? 'Обязательно: ' + previous.intent.must.join('; ') : '',
      previous.intent.prefer.length ? 'Желательно: ' + previous.intent.prefer.join('; ') : ''].filter(Boolean).join('\n'))) : null,
    choice?.draft.clarifications?.length ? block('Требуют уточнения',...choice.draft.clarifications.map(display)) : null,
    form].filter(Boolean));
  form.onsubmit = async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const value = name => String(fields.get(name) ?? '').trim();
    const range = (from,to,transform) => value(from) || value(to) ? {min:value(from) ? transform(value(from)) : undefined,max:value(to) ? transform(value(to)) : undefined} : undefined;
    const mode = value('delivery');
    const submissionId = requestId;
    submit.disabled = true;
    try {
      if (from.value && to.value && from.value > to.value) throw new Error('Начало периода вылета позже конца.');
      const originIds = [...new Set([...selected,...placeIds(otherCity.value)])];
      const destinationIds = destination.value === (hard.destinationIds?.map(placeName).join(', ') ?? '')
        ? hard.destinationIds : placeIds(destination.value);
      const old = hard.originIds ?? [];
      const changed = hard.originAirports !== originAirports || old.length !== originIds.length || old.some(id => !originIds.includes(id));
      const zones = new Set(originIds.map(id => known.get(id)?.zone).filter(Boolean));
      const zone = !changed ? notifications.timeZone : zones.size === 1 ? [...zones][0] : 'Europe/Moscow';
      const partyValue = party.read(zone);
      const profile = { ...previous, id:profileId, travelers:partyValue.travelers, rooms:partyValue.rooms,
        hard:{ ...hard, originAirports, originIds:originIds.length ? originIds : undefined, destinationIds:destinationIds?.length ? destinationIds : undefined,
          departureDates:value('from') || value('to') ? {from:value('from') || undefined,to:value('to') || undefined} : undefined,
          nights:range('minNights','maxNights',Number),
          totalBudget:value('budget') ? {amount:value('budget'),currency:value('currency').toUpperCase()} : undefined,
          minHotelStars:form.elements.stars.disabled ? hard.minHotelStars : value('stars') ? Number(value('stars')) : undefined,
          tripTypes:value('trip') ? [value('trip')] : (hard.tripTypes?.length > 1 ? hard.tripTypes : undefined) },
        preferred:{...preferred,maxFlightStops:trip.value === 'hotel' ? preferred.maxFlightStops : fields.has('direct') ? 0
          : (preferred.maxFlightStops === 0 ? undefined : preferred.maxFlightStops)},
        notifications:{...notifications,timeZone:zone,mode:mode === 'digest' ? {kind:mode,localTime:value('time')} : {kind:mode}},
        tezFamilyConsent:fields.has('tezConsent'),
        showPotentialOffers:fields.has('potential') ? true : previous.showPotentialOffers === undefined ? undefined : false };
      for (const criteria of trip.value !== (hard.tripTypes?.length === 1 ? hard.tripTypes[0] : '') ? [profile.hard,profile.preferred] : []) {
        if (trip.value === 'flight') for (const key of ['hotelIds','minHotelStars','mealPlanIds','transferIncluded','nights']) delete criteria[key];
        if (trip.value === 'hotel') for (const key of ['maxFlightStops','minCheckedBags','transferIncluded','originIds','originAirports']) delete criteria[key];
      }
      const name = value('name') || (destinationIds?.map(placeName).join(', ') || 'Поиск поездки').slice(0,80);
      await api('action',{kind:'save-profile',value:{name,enabled:settings?.enabled ?? true,
        instantExceptionalDeals:settings?.instantExceptionalDeals ?? home.searchDefaults.instantExceptionalDeals,profile},
        expectedRevision:settings?.revision ?? null,requestId:submissionId});
      if (pendingDraft()?.requestId === submissionId) persistDraft(null);
      if (id === generation) {
        await navigate('searches');
        const saved = home?.profiles.find(item=>item.profile.id===profileId);
        if (profile.tezFamilyConsent && saved && !saved.profile.tezFamilyConsent)
          message('Поиск сохранён. Согласие TEZ сброшено из-за изменения данных ребёнка; его можно включить снова в настройках.');
      }
    }
    catch (error) {
      if (id !== generation) return;
      if (error.status === 409) {
        await navigate('searches');
        message('Поиск изменился. Черновик не перезаписал новую версию.');
      } else message(error.message);
    }
    finally { submit.disabled = false; }
  };
}
function draftForm(previous = '', state = {}) {
  const pending = pendingDraft();
  if (pending?.kind === 'editor' && !confirm('Заменить несохранённый черновик?')) return;
  const id = ++generation;
  const text = el('textarea',{maxlength:1500,placeholder:'Например: две недели в Таиланде в марте, из Москвы, двое взрослых и ребёнок 7 лет'});
  text.value = previous || '';
  const snapshot = () => ({kind:'description',text:text.value,continuation:state.continuation,profileId:state.profileId,question:state.question});
  text.oninput = () => persistDraft(snapshot());
  content.replaceChildren(block(state.profileId ? 'Изменить поиск' : 'Новый поиск',
    display(state.question || (state.profileId || state.continuation ? 'Что изменить в поиске?' : 'Куда хочется поехать? Напишите всё, что уже решили.')),
    el('label',{},state.question ? 'Ваш ответ' : 'Описание поездки',text),
    state.question ? display('Можно ответить «неважно» или написать «начинай», чтобы перейти к итогу.') : null,
    button(state.question ? 'Ответить' : 'Продолжить',async () => {
      let result;
      try { result = await api('action',{kind:'draft',text:text.value.trim(),id:state.profileId,continuation:state.continuation}); }
      catch (error) { if (id === generation) throw error; return; }
      if (id !== generation) return;
      const { choices, continuations } = result;
      if (!choices.length) return message('Параметры не распознаны. Опишите поездку другими словами или заполните поиск пошагово.');
      const next = (choice, index) => {
        const continuation = continuations?.[index];
        if (choice.question) {
          const nextState = {continuation,question:choice.question,profileId:state.profileId};
          persistDraft({kind:'description',text:'',...nextState});
          return draftForm('',nextState);
        }
        const settings = {...choice.draft.value,revision:choice.draft.expectedRevision ?? undefined};
        if (result.reviews?.[index]) {
          const requestId = crypto.randomUUID();
          const review = {kind:'review',settings,choice:{...choice,continuation},requestId,summary:result.reviews[index]};
          persistDraft(review);
          return reviewSearch(review);
        }
        return editSearch(settings,{...choice,continuation});
      };
      if (choices.length === 1) return next(choices[0],0);
      content.replaceChildren(block('Кто едет?',...choices.map((choice,index)=>{
        const { adults, children } = choice.draft.pendingParty;
        return button(adults + ' ' + plural(adults,['взрослый','взрослых','взрослых'])
          + (children ? ', ' + children + ' ' + plural(children,['ребёнок','ребёнка','детей']) : '')
          + ' · ' + choice.rooms + ' ' + plural(choice.rooms,['номер','номера','номеров']),()=>next(choice,index));
      })));
    },true),button('Пошагово',() => { persistDraft(null); editSearch(); })));
}
function reviewSearch({settings,choice,requestId,summary}) {
  const id = ++generation;
  content.replaceChildren(block('Проверьте поиск',display(summary),
    button(settings.revision ? 'Сохранить поиск' : 'Начать поиск',async()=>{
      await api('action',{kind:'save-profile',value:choice.draft.value,
        expectedRevision:choice.draft.expectedRevision,requestId});
      if (pendingDraft()?.requestId === requestId) persistDraft(null);
      if (id === generation) await navigate('searches');
    },true),
    row(button('Уточнить словами',()=>draftForm('',{continuation:choice.continuation,
      profileId:settings.revision ? settings.profile.id : undefined})),
    button('Изменить',()=>editSearch(settings,choice))),
    button('Отмена',()=>{ persistDraft(null); return navigate('searches'); })));
}
function keywords(saved) {
  generation++;
  const field = el('textarea',{maxlength:2000},saved.keywords.join(', '));
  const act = words => api('action',{kind:'keywords',id:saved.profile.id,words});
  content.replaceChildren(block('Ключевые слова',display('Для разбора достаточно совпадения по направлению или городу вылета. Условия поиска проверяются отдельно. Пустой список отключает фильтр.'),
    el('label',{},'Слова направления через запятую',field),
    row(button('Сгенерировать',async()=>{ field.value=(await act()).words.join(', '); }),
      button('Сохранить',async()=>{ await act(csv(field.value)); await navigate('searches'); },true))));
}
async function listOffers() {
  const id = ++generation;
  const view = el('select',{},...opt([['best','Выгодные'],['cheapest','Дешевле всего'],['recent','Свежие'],
    ['favorites','Избранное'],['hidden','Скрытые'],['history','История']],offerView));
  const profile = el('select',{'aria-label':'Фильтр по поиску'},...opt([['','Все поездки'],
    ...home.profiles.filter(saved=>saved.enabled).map(saved=>[saved.profile.id,saved.name])],offerProfile));
  profile.hidden = ['favorites','hidden'].includes(offerView);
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
    if (id === generation) content.replaceChildren(block('Сравнение',display(text),button('К предложениям',listOffers)));
  });
  compareButton.disabled = compareIds.size < 2;
  function renderCards() {
    const phrase=filter.value.trim().toLocaleLowerCase('ru');
    function card(offer) {
      const box=el('input',{type:'checkbox',checked:compareIds.has(offer.id)});
      box.onchange=()=>selection(offer,box);
      let link;
      try { const url=new URL(offer.link); if (url.protocol==='https:' && !url.username && !url.password) link=el('a',{class:'link',href:url.href,target:'_blank',rel:'noopener noreferrer'},'Открыть источник'); }
      catch { /* No source link. */ }
      const change = async disposition => {
        await api('action',{kind:'offer-disposition',id:offer.id,disposition,requestId:crypto.randomUUID()});
        if (id !== generation) return;
        if (disposition === 'dismiss') compareIds.clear();
        await listOffers();
      };
      return el('article',{},el('h3',{},offer.title),display(offer.body),row(link,
        offer.favorite || !offer.unavailable ? button(offer.favorite ? 'Убрать из избранного' : 'В избранное',
          () => change(offer.favorite ? 'unfavorite' : 'favorite')) : null,
        offer.hidden || !offer.unavailable ? button(offer.hidden ? 'Восстановить' : 'Скрыть',
          () => change(offer.hidden ? 'restore' : 'dismiss')) : null),
      offer.unavailable || offer.hidden ? null : el('label',{},box,'Выбрать для сравнения'));
    }
    const matching = results.filter(offer=>(offer.title+' '+offer.body).toLocaleLowerCase('ru').includes(phrase));
    const indicative = matching.filter(offer=>offer.indicative);
    cards.replaceChildren(...matching.filter(offer=>!offer.indicative).map(card),
      ...(indicative.length ? [el('h3',{},'Требуют уточнения'),...indicative.map(card)] : []));
    if (!cards.childElementCount) cards.append(display(phrase?'На этой странице ничего не найдено.':'В этом списке пока нет предложений.'));
  }
  let cursor;
  const more=button('Показать ещё',async()=>load(),false);
  async function load() {
    const query = new URLSearchParams({view:offerView});
    if (!profile.hidden && offerProfile) query.set('profile',offerProfile);
    if (cursor) query.set('cursor',cursor);
    const page=await read('offers?'+query);
    if (!page || id !== generation) return;
    results.push(...page.items);
    cursor=page.nextCursor;
    more.hidden=!cursor;
    renderCards();
  }
  more.hidden=true;
  view.setAttribute('aria-label','Список и порядок предложений');
  view.onchange=()=>{ offerView=view.value; listOffers().catch(error=>message(error.message)); };
  profile.onchange=()=>{ offerProfile=profile.value; compareIds.clear(); listOffers().catch(error=>message(error.message)); };
  filter.oninput=renderCards;
  content.replaceChildren(el('h2',{},'Предложения'),view,profile,
    offerView==='cheapest' ? display('По полной оценке на состав в RUB. Остальные — в конце.') : null,
    filter,compareButton,cards,more);
  await load();
}
tg?.ready();
tg?.expand();
navigation.forEach(btn => { btn.onclick = () => navigate(btn.dataset.tab).catch(error=>message(error.message)); });
navigate(current).catch(error=>message(error.message));
