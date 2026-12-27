import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openSearchAi } from './runtime/searchAi';
import { configureAiModel } from './runtime/aiModel';
import { readMiniAppConfig } from "./runtime/miniAppConfig";
import { openOpenAiCosts } from './reports/openAiCosts';
import { loadRuntimeEnv } from './config';
import { rootLogger } from './logging/logger';
import { runTravelRuntime } from './runtime/bootstrap';
import { createStage1HostPorts } from './runtime/parsing';
import { readProductionPricing } from './runtime/productionPricing';
import { publicPostPolicy, readProductionSources } from './runtime/productionSources';
import { createTravelHostWithSources } from './runtime/sources';
import { openAiClient, wholePostParser } from './runtime/wholePost';
import { channelPeerId, telegramSource } from './telegram/sourceMessage';
import type { ApprovedTelegramPostLookup } from './runtime/sourcesManual';
import type { RawSourceMessage } from './domain';

async function main() {
  loadRuntimeEnv();
  configureAiModel();
  const sources = readProductionSources(process.env);
  let lookup: ApprovedTelegramPostLookup | undefined;
  const publicPosts = publicPostPolicy(process.env.TRIP_PUBLIC_TELEGRAM_REVISIONS, target => lookup?.(target));
  const { stage1, matching, itinerary } = createStage1HostPorts(undefined, publicPosts.authorizeCapture);

  const enabled = process.env.TRIP_OPENAI_WHOLE_POST ?? '0';
  if (enabled !== '0' && enabled !== '1') throw new Error('Invalid TRIP_OPENAI_WHOLE_POST');
  const channels = (process.env.TRIP_OPENAI_PUBLIC_CHANNELS ?? '').split(',').map(name => name.trim()).filter(Boolean);
  const key = process.env.OPENAI_API_KEY?.trim();
  if (enabled === '1' && (!key || !channels.length || channels.some(name => !/^[a-z][a-z0-9_]{3,31}$/i.test(name)))) {
    throw new Error('Whole-post parsing requires an OpenAI project key and explicit public channels');
  }
  const client = enabled === '1' && key ? openAiClient(key) : undefined;
  const transport: Parameters<typeof wholePostParser>[2] | undefined = client
    ? (request, signal) => client.chat.completions.create(request, { signal }) : undefined;

  const data = dirname(process.env.SQLITE_PATH ?? './data/tours.db');
  if (transport) mkdirSync(data, { recursive: true });
  const usagePath = join(data, 'openai-usage.sqlite');
  const costs = transport || existsSync(usagePath) ? openOpenAiCosts(usagePath) : undefined;
  const authorizeWholePost = ({ revision: { post } }: RawSourceMessage) =>
    post.source === telegramSource && channels.some(username => {
      const lease = lookup?.({ kind: 'username', value: username.toLowerCase() });
      return lease?.authorized() === true && channelPeerId(lease.peer.channelId) === post.peerId;
    });
  const searchAi = transport && client ? openSearchAi(join(data, 'search-assistant.sqlite'), transport, costs, authorizeWholePost,
    (request, signal) => client.responses.create(request, { signal })) : undefined;
  try {
    await runTravelRuntime({
      openAiCosts: costs, searchAi, miniApp: readMiniAppConfig(process.env),
      primaryParser: transport && ((fallback, local) => wholePostParser(fallback, authorizeWholePost,
        transport, costs, searchAi && {test:searchAi.shouldSkip,local})),
      stage1: {
        ...stage1,
        approveA: request => stage1.approveA(request) && publicPosts.approveRevision(request.revision),
      },
      matching: { ...matching, ...readProductionPricing(process.env.TRIP_FAMILY_PRICE_EVIDENCE, username => {
        const lease = lookup?.({ kind: 'username', value: username });
        return lease?.authorized() ? channelPeerId(lease.peer.channelId) : undefined;
      }) },
      itinerary: { ...itinerary, verify: () => undefined },
      llmProbe: true,
      createHostWithSources: (bot, host) => {
        const runtime = createTravelHostWithSources(bot, { ...host, sources });
        lookup = runtime.lookupTelegram;
        return runtime;
      },
    });
  } finally { await searchAi?.close(); costs?.close(); }
}

void main().catch(() => {
  rootLogger.fatal('Travel runtime startup or shutdown failed');
  process.exitCode = 1;
});
