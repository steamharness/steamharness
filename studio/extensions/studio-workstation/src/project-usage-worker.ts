import { parentPort, workerData } from 'node:worker_threads';
import { readProjectUsage, type UsageJob } from './project-usage-reader';
import { readBotChats, searchBotChats } from './bot-chat-history';
import { readRunPresentations } from './notification-run-reader';

const result = workerData.kind === 'run-notices' ? readRunPresentations(workerData)
  : workerData.kind === 'search-bot-chats' ? searchBotChats(workerData)
  : workerData.kind === 'bot-chats' ? readBotChats(workerData) : readProjectUsage(workerData as UsageJob);
void result.then(value => parentPort?.postMessage(value));
