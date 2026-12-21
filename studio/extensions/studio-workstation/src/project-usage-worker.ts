import { parentPort, workerData } from 'node:worker_threads';
import { readProjectUsage, type UsageJob } from './project-usage-reader';
import { readBotChats, searchBotChats } from './bot-chat-history';

const result = workerData.kind === 'search-bot-chats' ? searchBotChats(workerData)
  : workerData.kind === 'bot-chats' ? readBotChats(workerData) : readProjectUsage(workerData as UsageJob);
void result.then(value => parentPort?.postMessage(value));
