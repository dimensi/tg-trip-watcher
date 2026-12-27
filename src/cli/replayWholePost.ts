import type { ChatCompletion } from 'openai/resources/chat/completions';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, closeSync, openSync } from 'node:fs';
import { parse } from 'dotenv';
import { aiReserve } from '../runtime/aiModel';
import { inlineLinks } from '../domain/inlineLinks';
import { parseStage1 } from '../parser/stage1';
import type { RawSourceMessage } from '../domain';
import { decodeWholePost, openAiWholePostTransport, prepareWholePost } from '../runtime/wholePost';

async function main() {
  const [corpusPath, envPath, reportPath] = process.argv.slice(2);
  if (!corpusPath || !envPath || !reportPath) throw new Error('Expected corpus, project env file and new report path');
  const corpus = readFileSync(corpusPath, 'utf8');
  const headers = [...corpus.matchAll(/^> [^\r\n]+?\[(\d{1,2} [A-Z][a-z]{2} \d{4}) at (\d{2}:\d{2}:\d{2})\]:\r?$/gm)];
  if (headers.length !== 18 || headers[0].index !== 0) throw new Error('Expected exactly 18 exported Telegram posts');
  const prepared = headers.map((header, index) => {
    const text = corpus.slice(header.index + header[0].length, headers[index + 1]?.index ?? corpus.length).trim();
    const instant = new Date(header[1] + ' 00:00:00 GMT').toISOString().slice(0, 10) + 'T' + header[2] + '+03:00';
    const message: RawSourceMessage = {
      revision: { post: { source: 'telegram.mtproto', peerId: '-1001', messageId: String(index + 1) },
        contentHash: createHash('sha256').update(text).digest('hex') },
      text, postedAt: instant, observedAt: instant, entities: [], links: inlineLinks(text).map(link => link.url),
    };
    return { message, request: prepareWholePost(message) };
  });
  if (process.argv[5] === '--compare') {
    const live = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    const local = [];
    for (const [index, { message }] of prepared.entries()) {
      const result = await parseStage1(message);
      local.push({ post: index + 1, status: result.status, offers: result.status === 'retryable-failure' ? []
        : result.candidates.map(candidate => ({ ...candidate.terms, linked: candidate.sources[0].links.length })) });
    }
    writeFileSync(reportPath, JSON.stringify({ ...live, local }, null, 2));
    return;
  }
  if (process.argv[5] === '--project') {
    const live = JSON.parse(readFileSync(reportPath, 'utf8')) as { replies: Record<number, ChatCompletion> };
    const projection = prepared.flatMap(({ message, request }, index) => {
      const response = live.replies[index + 1];
      if (!response) return [];
      try { return [{ post: index + 1, ...decodeWholePost(message, request, response) }]; }
      catch { return []; }
    });
    writeFileSync(reportPath, JSON.stringify({ ...live, projection }, null, 2));
    return;
  }
  const ceiling = 65_666_050;
  const potential = prepared.reduce((sum, item) => sum + item.request.reserveNanoUsd, 0);
  if (potential > ceiling || prepared.some(({ request }) => /(?:https?:\/\/|tg:\/\/)/iu.test(JSON.stringify(request.request.messages)))) {
    throw new Error('Replay exceeds budget or contains an unredacted URL');
  }
  // Exclusive creation is also the guard against accidentally repeating a paid replay.
  closeSync(openSync(reportPath, 'wx', 0o600));
  const apiKey = parse(readFileSync(envPath)).OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error('Project OPENAI_API_KEY missing');
  const transport = openAiWholePostTransport(apiKey);
  const rows: object[] = [];
  const replies: Record<number, ChatCompletion> = {};
  let calls = 0;
  let committed = 0;
  let reported = 0;
  let usageResponses = 0;
  let stopped: string | undefined;
  const save = () => writeFileSync(reportPath, JSON.stringify({
    calls, plannedCeilingUsd: potential / 1e9, reservedUsd: committed / 1e9, reportedUsd: reported / 1e9,
    usageResponses, stopped, rows, replies,
  }, null, 2));
  save();
  for (const [index, { message, request }] of prepared.entries()) {
    if (committed + request.reserveNanoUsd > ceiling) break;
    committed += request.reserveNanoUsd;
    calls++;
    save();
    try {
      const response = await transport(request.request);
      replies[index + 1] = response;
      save();
      const usage = response.usage;
      if (usage) {
        usageResponses++;
        const debit = aiReserve(usage.prompt_tokens, usage.completion_tokens, usage.prompt_tokens_details?.cached_tokens);
        reported += debit;
        if (debit > request.reserveNanoUsd) { stopped = 'usage-exceeded-reserve'; save(); break; }
      }
      const { candidates, rejected, lostFields } = decodeWholePost(message, request, response);
      rows.push({ post: index + 1, rejected, lostFields, usage, linksInSource: message.links.length, offers: candidates.map(candidate => ({
        ...candidate.terms, linked: candidate.sources[0].links.length,
      })) });
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
      rows.push({ post: index + 1, outcome: typeof status === 'number' ? 'http-' + status : 'invalid-or-unavailable' });
      if ([401, 402, 403, 429].includes(Number(status))) stopped = 'authorization-or-billing';
    }
    save();
    if (stopped) break;
  }
  process.stdout.write(JSON.stringify({ calls, usageResponses, stopped, reservedUsd: committed / 1e9, reportedUsd: reported / 1e9 }) + '\n');
}

void main().catch(() => { process.stderr.write('Whole-post replay stopped before completion.\n'); process.exitCode = 1; });
