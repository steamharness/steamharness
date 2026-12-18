import { parentPort, workerData } from 'node:worker_threads';
import { readProjectUsage, type UsageJob } from './project-usage-reader';
import { readBotChats } from './bot-chat-history';

void (workerData.kind === 'bot-chats' ? readBotChats(workerData) : readProjectUsage(workerData as UsageJob)).then(result => parentPort?.postMessage(result));
