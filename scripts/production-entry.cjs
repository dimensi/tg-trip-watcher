const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { get } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createRequire } = require('node:module');

const entry = resolve('dist/index.js');
const appRequire = createRequire(entry);
const owner = 101;
const channel = 123;
const send = message => process.send(message);

function postText() {
  const date = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
    .split('-').reverse().join('.');
  return `Анталья, 6 ночей\nВылет из: #Казань\nДаты: ${date(30)} - ${date(36)}\nЦена: 68200₽\nБронь: https://reserve.example/package`;
}

function installFakeTransports() {
  const Module = require('node:module');
  const load = Module._load;
  const botInfo = { id: 999, is_bot: true, first_name: 'Bot', username: 'fixture_bot' };
  const reply = result => new Response(JSON.stringify({ ok: true, result }));
  let updateId = 0;
  let messageId = 1000;
  let pending;
  const updates = [[]];
  const submit = update => {
    updates.push([update]);
    pending?.();
  };
  const fetch = async (input, init) => {
    const method = new URL(input).pathname.split('/').at(-1);
    const payload = JSON.parse(init?.body ?? '{}');
    if (method === 'getMe') return reply(botInfo);
    if (method === 'setMyCommands') {
      assert.deepEqual(payload.commands.map(command => command.command),
        ['travel', 'channels', 'addchannel', 'rmchannel', 'reports', 'costs', 'status', 'help', 'start']);
      send({ type: 'command-menu' });
      return reply(true);
    }
    if (method === 'deleteWebhook' || method === 'answerCallbackQuery') return reply(true);
    if (method === 'sendMessage') {
      if (payload.text.includes('Статус бота')) {
        send({ type: 'reply-pending' });
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            send({ type: 'reply-aborted' });
            reject(init.signal.reason);
          }, { once: true });
        });
      }
      const message = {
        message_id: ++messageId, date: Math.floor(Date.now() / 1000), from: botInfo,
        chat: { id: Number(payload.chat_id), type: 'private', first_name: 'Owner' },
        text: payload.text, reply_markup: payload.reply_markup,
      };
      send({ type: 'message', message });
      return reply(message);
    }
    assert.equal(method, 'getUpdates');
    if (payload.limit === 1) {
      send({ type: 'offset', offset: payload.offset });
      return reply([]);
    }
    assert.equal(payload.timeout, 30);
    send({ type: 'poll' });
    while (!updates.length) {
      await new Promise((resolve, reject) => {
        const abort = () => { pending = undefined; reject(init.signal.reason); };
        init.signal.addEventListener('abort', abort, { once: true });
        pending = () => { pending = undefined; init.signal.removeEventListener('abort', abort); resolve(); };
      });
    }
    return reply(updates.shift());
  };
  const shim = join(appRequire.resolve('grammy'), '..', 'shim.node.js');
  Module._load = function (id, parent, ...args) {
    if (id === 'node-fetch' && parent?.filename === shim) return { default: fetch };
    return load.call(this, id, parent, ...args);
  };
  globalThis.fetch = async (input, { signal } = {}) => {
    assert.equal(process.env.TRIP_CBR, '1');
    assert.equal(new URL(input).hostname, 'www.cbr.ru');
    send({ type: 'initial-fx' });
    return new Promise((_resolve, reject) => {
      const abort = () => { send({ type: 'fx-abort' }); reject(signal.reason); };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
  };
  const { Api, TelegramClient } = appRequire('telegram');
  const { returnBigInt } = appRequire('telegram/Helpers');
  const id = returnBigInt(channel);
  const auth = TelegramClient.prototype;
  auth.connect = async () => { send({ type: 'connect' }); return true; };
  auth.isUserAuthorized = async () => true;
  auth.destroy = async () => { send({ type: 'destroy' }); };
  let handler;
  auth.addEventHandler = callback => { handler = callback; };
  auth.removeEventHandler = callback => { if (callback === handler) handler = undefined; };
  auth.getEntity = async alias => {
    assert.equal(alias, '@approved_trips');
    return new Api.Channel({ id, title: 'Fixture', date: 1, username: 'approved_trips',
      photo: new Api.ChatPhotoEmpty(), accessHash: returnBigInt(43) });
  };
  const post = new Api.Message({
    id: 8, peerId: new Api.PeerChannel({ channelId: id }), date: Math.floor(Date.now() / 1000),
    message: process.env.TRIP_ENTRY_FIXTURE_POST,
    entities: [],
  });
  auth.invoke = async request => {
    if (request instanceof Api.channels.GetFullChannel) return { fullChat: new Api.ChannelFull({ id, pts: 100 }) };
    if (request instanceof Api.updates.GetChannelDifference) {
      return new Api.updates.ChannelDifferenceEmpty({ pts: request.pts, final: true });
    }
    if (request instanceof Api.messages.GetHistory) return new Api.messages.Messages({ messages: [], users: [], chats: [] });
    if (request instanceof Api.channels.GetMessages) {
      assert.equal(request.channel.channelId.toString(), String(channel));
      assert.equal(request.id[0].id, post.id);
      send({ type: 'lookup' });
      return new Api.messages.Messages({ messages: [post], users: [], chats: [] });
    }
    assert.fail('Unexpected MTProto request ' + request.className);
  };
  process.on('message', value => {
    const from = { id: value.id ?? owner, is_bot: false, first_name: 'Owner' };
    if (value.type === 'live') {
      assert.ok(handler);
      void handler(new Api.UpdateNewChannelMessage({ message: post, pts: 101, ptsCount: 1 }));
      return;
    }
    if (value.type === 'click') {
      submit({ update_id: ++updateId, callback_query: {
        id: String(updateId), from, data: value.data, message: value.message, chat_instance: String(owner),
      } });
      return;
    }
    const text = value.text;
    submit({ update_id: ++updateId, message: {
      message_id: ++messageId, date: Math.floor(Date.now() / 1000), text, from,
      chat: { id: from.id, type: 'private', first_name: 'Owner' }, reply_to_message: value.reply,
      entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : undefined,
    } });
  });
  // Joining the runtime should let the child exit through the real entry handler.
  process.channel.unref();
}

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(30);
  }
  assert.fail('Timed out waiting for ' + label);
}

function ready(socketPath) {
  return new Promise(resolve => {
    get({ socketPath, path: '/ready', agent: false }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode === 200));
    }).on('error', () => resolve(false));
  });
}

async function verify() {
  assert.equal(process.version, 'v24.24.0');
  const dir = mkdtempSync(join(tmpdir(), 'trip-entry-'));
  const config = join(dir, 'config.json');
  const dbPath = join(dir, 'tours.db');
  const session = join(dir, 'telegram.session');
  const socket = join(dir, 'ops.sock');
  const record = Buffer.alloc(270, 1);
  record.writeUInt16BE(9, 1);
  record.write('192.0.2.1', 3);
  record.writeUInt16BE(443, 12);
  writeFileSync(session, '1' + record.toString('base64'), { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ chatId: null, filters: { maxPrice: 80000, departureCities: ['Казань'] },
    telegram: { sessionPath: session, channels: [] } }), { mode: 0o600 });
  const Database = appRequire('better-sqlite3');
  const original = postText();
  const legacy = new Database(dbPath);
  try {
    legacy.exec(`
      CREATE TABLE tours (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_channel TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        raw_text TEXT NOT NULL,
        parsed_json TEXT NOT NULL,
        matched_filters INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(source_channel, message_id)
      );
      CREATE TABLE sent_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tour_id INTEGER NOT NULL UNIQUE REFERENCES tours(id),
        sent_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    legacy.prepare(`INSERT INTO tours (id, source_channel, message_id, raw_text, parsed_json, matched_filters)
      VALUES (17, 'approved_trips', 8, ?, '{}', 1)`).run(original);
    legacy.exec("INSERT INTO sent_notifications (id, tour_id, sent_at) VALUES (19, 17, '2026-12-13 12:00:00')");
  } finally { legacy.close(); }
  function rows(sql) {
    const db = new Database(dbPath, { readonly: true, timeout: 100 });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  function checkLegacyHistory() {
    assert.deepEqual(rows('SELECT id, source_channel, message_id, offer_index, raw_text FROM tours'), [{
      id: 17, source_channel: 'approved_trips', message_id: 8, offer_index: 0, raw_text: original,
    }]);
    assert.deepEqual(rows('SELECT id, tour_id, sent_at FROM sent_notifications'), [{
      id: 19, tour_id: 17, sent_at: '2026-12-13 12:00:00',
    }]);
  }
  let child;
  let events;
  let exit;
  function start(settings = {}) {
    events = [];
    child = spawn(process.execPath, ['--require', __filename, entry], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { PATH: process.env.PATH, HOME: dir, NODE_ENV: 'production', TRIP_ENTRY_FIXTURE: '1',
        TRIP_ENTRY_FIXTURE_POST: original,
        DOTENV_CONFIG_PATH: join(dir, 'empty.env'), CONFIG_PATH: config, SQLITE_PATH: dbPath, OPS_SOCKET_PATH: socket,
        TELEGRAM_OWNER_USER_ID: String(owner), BOT_TOKEN: '1:fixture', TELEGRAM_API_ID: '1', TELEGRAM_API_HASH: 'fixture',
        ...settings },
    });
    child.on('message', event => events.push(event));
    exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); });
  }
  const seen = type => events.some(event => event.type === type);
  const messages = () => events.filter(event => event.type === 'message').map(event => event.message);
  async function stop({ polling = true } = {}) {
    child.kill('SIGTERM');
    const guard = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try { assert.deepEqual(await exit, { code: 0, signal: null }); } finally { clearTimeout(guard); }
    assert.equal(seen('offset'), polling);
    assert.equal(existsSync(socket), false);
  }
  const command = (text, id) => child.send({ type: 'command', text, id });
  async function step(prefix, action) {
    const before = messages().length;
    action();
    return until(() => messages().slice(before).find(message => message.text.includes(prefix)), prefix);
  }
  function click(message, label) {
    const button = message.reply_markup.inline_keyboard.flat().find(button => button.text === label);
    assert.ok(button, label);
    child.send({ type: 'click', data: button.callback_data, message });
  }
  try {
    start();
    await until(() => ready(socket), 'unbound readiness');
    for (const asset of ['index.html', 'app.js', 'style.css']) assert.ok(existsSync(resolve('assets/mini-app', asset)));
    checkLegacyHistory();
    assert.ok(seen('command-menu'));
    assert.equal(seen('connect'), false);
    command('/start', 102);
    await until(() => events.filter(event => event.type === 'poll').length >= 3, 'non-owner update');
    assert.equal(JSON.parse(readFileSync(config)).chatId, null);
    await step('Активные поиски:', () => command('/start'));
    assert.equal(JSON.parse(readFileSync(config)).chatId, owner);
    assert.ok(seen('connect'));
    const stale = ['/filters', '/setprice 90000', '/nights 7', '/dates 2027-01-01 2027-12-31',
      '/addcity Казань', '/rmcity Казань', '/addarrcity Пекин', '/rmarrcity Пекин', '/resetfilters'];
    const before = messages().length;
    for (const text of stale) command(text);
    const firstHome = await step('Активные поиски: 0', () => command('/travel'));
    assert.equal(messages().length, before + 1);
    assert.doesNotMatch(firstHome.text, /Прежний фильтр/);
    assert.deepEqual(rows('SELECT id FROM profiles WHERE data IS NOT NULL'), []);
    await step('Добавлен', () => command('/addchannel @approved_trips'));
    await until(() => ready(socket), 'checkpointed Telegram source');
    const menuHome = await step('Активные поиски:', () => command('/travel'));
    const menu = await step('Настройки поездок', () => click(menuHome, 'Настройки'));
    const firstPrompt = await step('Пришлите текст', () => click(menu, 'Добавить объявление'));
    const blocked = await step('Объявление недоступно', () => child.send({
      type: 'command', text: 'https://example.org/arbitrary', reply: firstPrompt,
    }));
    assert.equal(seen('lookup'), false);
    const previewPost = prompt => step('Предварительный разбор', () => child.send({
      type: 'command', text: 'https://t.me/approved_trips/8', reply: prompt,
    }));
    const prompt = await step('Пришлите текст', () => click(blocked, 'Попробовать ещё раз'));
    const revokedPreview = await previewPost(prompt);
    await step('Удалён', () => command('/rmchannel @approved_trips'));
    await step('Действие отклонено', () => click(revokedPreview, 'Подтвердить'));
    assert.equal(events.filter(event => event.type === 'lookup').length, 1);
    assert.equal(rows('SELECT count(*) AS n FROM inbox')[0].n, 0);
    await step('Добавлен', () => command('/addchannel @approved_trips'));
    await until(() => ready(socket), 'restored Telegram channel');
    const secondMenuHome = await step('Активные поиски:', () => command('/travel'));
    const secondMenu = await step('Настройки поездок', () => click(secondMenuHome, 'Настройки'));
    const secondPrompt = await step('Пришлите текст', () => click(secondMenu, 'Добавить объявление'));
    const preview = await previewPost(secondPrompt);
    assert.equal(rows('SELECT count(*) AS n FROM inbox')[0].n, 0);
    await step('Готово.', () => click(preview, 'Подтвердить'));
    await until(() => rows('SELECT id FROM versions').length, 'manual import projected without a search');
    assert.deepEqual(rows('SELECT id FROM delivery'), []);
    const { TravelStore } = appRequire('./storage');
    const store = new TravelStore(dbPath);
    try {
      assert.ok(store.saveProfile(String(owner), null, { kind: 'native', profile: {
        id: 'native', hard: { originIds: ['KZN'] }, preferred: {},
        travelers: [{ id: 'adult', role: 'adult', age: { kind: 'age', years: 31, asOf: '2026-12-01' } }],
        rooms: [{ id: 'room', travelerIds: ['adult'] }], notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
      } }));
    } finally { store.close(); }
    const receipt = await until(() => rows("SELECT outcome FROM delivery WHERE state='receipt'")[0], 'verified delivery receipt');
    const notification = messages().find(message => String(message.message_id) === JSON.parse(receipt.outcome).messageId);
    assert.equal(notification?.chat.id, owner);
    assert.equal(JSON.parse(rows("SELECT \"match\" FROM matches WHERE profile='native'")[0].match).status, 'eligible');
    assert.equal(events.filter(event => event.type === 'lookup').length, 3);
    await stop();
    assert.ok(seen('destroy'));

    const oldConfig = { ...JSON.parse(readFileSync(config)), filters: { departureCities: ['Казань'], arrivalCities: ['Пекин'] } };
    writeFileSync(config, JSON.stringify(oldConfig));
    start();
    await until(() => ready(socket), 'saved-session readiness after restart');
    assert.ok(seen('connect'));
    child.send({ type: 'live' });
    await until(() => rows('SELECT count(*) AS n FROM raw_observations')[0].n >= 2, 'duplicate live capture after restart');
    await step('Активные поиски: 1', () => command('/travel'));
    assert.equal(rows('SELECT count(*) AS n FROM inbox')[0].n, 1);
    assert.equal(rows("SELECT count(*) AS n FROM delivery WHERE state='receipt'")[0].n, 1);
    checkLegacyHistory();
    assert.deepEqual(rows('SELECT id FROM profiles WHERE data IS NOT NULL'), [{ id: 'native' }]);
    const pasteMenuHome = await step('Активные поиски:', () => command('/travel'));
    const pasteMenu = await step('Настройки поездок', () => click(pasteMenuHome, 'Настройки'));
    const pastePrompt = await step('Пришлите текст', () => click(pasteMenu, 'Добавить объявление'));
    const booking = 'https://reserve.example/manual';
    const paste = 'Примеры для инструкции:\n' + original + '\n\n' +
      original.replace('#Казань', '#Москва').replace('https://reserve.example/package', booking);
    assert.ok(appRequire('./parser/regexParser').regexParseTour(paste).departureCities.includes('Казань'));
    const pastePreview = await step('Предварительный разбор', () => child.send({
      type: 'command', text: paste, reply: pastePrompt,
    }));
    await step('Готово.', () => click(pastePreview, 'Подтвердить'));
    const manual = await until(() => rows("SELECT a.offer FROM appearances a JOIN inbox i ON i.key=a.revision WHERE json_extract(i.message,'$.revision.post.source')='manual'")[0],
      'projected manual offer');
    const parsedPaste = rows("SELECT p.result FROM parse_results p JOIN inbox i ON i.key=p.revision WHERE json_extract(i.message,'$.revision.post.source')='manual'").map(({ result }) => JSON.parse(result))[0];
    assert.equal(parsedPaste.status, 'success');
    assert.equal(parsedPaste.candidates.length, 1);
    assert.equal(parsedPaste.candidates[0].terms.originId, 'MOW');
    const pasted = JSON.parse(manual.offer);
    assert.ok(pasted.contributions[0].candidate.sources[0].links.includes(booking));
    await until(() => rows(`SELECT json_extract("match",'$.status') AS status FROM matches WHERE version='${pasted.versionId}'`)[0]?.status === 'needs-evidence',
      'native search uses the live listing city, not the ignored example');
    await until(() => ready(socket), 'readiness after manual paste and projection');
    command('/status');
    await until(() => seen('reply-pending'), 'stalled interactive reply');
    await stop();
    assert.ok(seen('reply-aborted'));
    assert.ok(seen('destroy'));
    start({ TRIP_CBR: '1' });
    await until(() => seen('initial-fx'), 'initial FX request');
    await stop({ polling: false });
    assert.ok(seen('fx-abort'));
    assert.equal(seen('connect'), false);
    console.log('Compiled production entry passed: legacy tour and receipt preserved, owner binding, retired commands ignored, native search preserved on restart, current lease preview/import, one verified new receipt, readiness and joined shutdown.');
    console.log('SIGTERM during initial CBR prefetch canceled the fake FX request and exited before polling.');
    console.log('Pasted booking survived projection, the ignored listing did not supply native match evidence, and SIGTERM canceled the pending command reply.');
  } catch (error) {
    if (existsSync(dbPath)) {
      for (const table of ['jobs', 'parse_results', 'matches', 'delivery']) {
        try { console.error(table, JSON.stringify(rows('SELECT * FROM ' + table + ' LIMIT 8'))); } catch { /* startup may have failed */ }
      }
    }
    throw error;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exit;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.env.TRIP_ENTRY_FIXTURE === '1' && process.send) installFakeTransports();
else verify().catch(error => { console.error(error); process.exitCode = 1; });
