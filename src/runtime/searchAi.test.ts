import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { openSearchAi } from './searchAi';

const reply = (value: unknown) => ({
  choices: [{ finish_reason:'stop', message:{content:JSON.stringify(value)} }],
  usage: {prompt_tokens:28,completion_tokens:12,total_tokens:40},
}) as ChatCompletion;

test('known geographic mismatch skips paid extraction, unknown and broad searches fail open, keywords only see destinations', async t => {
  let requests = 0;
  const ai = openSearchAi(':memory:',async request => {
    requests++;
    assert.equal(request.messages[1].content,'["TH"]');
    return reply({ keywords:['Таиланд','Патайя','Thai vacation'] });
  });
  t.after(() => ai.close());
  const first = { owner:'owner',id:'family',destinations:['TH'] };
  ai.setActive(() => [first]);
  assert.equal(ai.shouldSkip('Горящий тур в Анталью из Москвы'),false);
  await Promise.all([ai.sync(),ai.sync()]);
  assert.equal(requests,1);
  for (const text of ['Паттайя из Москвы','Пхукет 12 ночей','DMK из Петербурга','В Патайю из Москвы','Питер, новый курорт','из Москвы в уютный отель']) {
    assert.equal(ai.shouldSkip(text),false,text);
  }
  assert.equal(ai.shouldSkip('Анталья из Москвы'),true);
  ai.setActive(() => [first,{owner:'owner',id:'broad',destinations:[]}]);
  assert.equal(ai.shouldSkip('Анталья из Москвы'),false);
  ai.setActive(() => [first]);
  ai.set(first.owner, first.id, first.destinations, []);
  assert.equal(ai.shouldSkip('Анталья из Москвы'),false);
  assert.equal(ai.skipped(),1);
  await ai.sync();
  assert.equal(requests,1);
});
