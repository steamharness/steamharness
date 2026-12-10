import { randomBytes } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readProjectManifestFromDirectory } from '@steamharness/project-manifest/node';
import { i18n } from '@steamharness/i18n';
import { readOnlineConnection } from '../online';
import { createAgentProcess, projectStateDirectory, readLocalAgent, readState, remoteApi, writeState, type Binding } from './agent';

const text = (zh: string, en: string) => i18n.language?.startsWith('zh') ? zh : en;

export async function remoteCommand(action: string, argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h') || action === 'help') {
    process.stdout.write(`${remoteHelp()}\n`);
    return 0;
  }
  const positionals: string[] = [];
  let json = false, userId: string | undefined, launcher: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i]!;
    if (argument === '--json') json = true;
    else if (argument === '--user' && ['bind','revoke'].includes(action) && argv[i + 1] && !argv[i + 1]!.startsWith('-')) userId = argv[++i];
    else if (argument === '--shared-worker' && action === 'start' && argv[i + 1] && !argv[i + 1]!.startsWith('-')) launcher = argv[++i];
    else if (argument.startsWith('-')) throw new Error(text(`无效选项 ${argument}`, `Invalid option ${argument}`));
    else positionals.push(argument);
  }
  if (positionals.length > 1) throw new Error(text('请指定一个项目目录。', 'Specify one project directory.'));
  if (!['start','stop','bind','status','revoke'].includes(action)) throw new Error(text('未知的远程项目命令。', 'Unknown remote project command.'));
  const directory = await realpath(positionals[0] ?? process.cwd());
  const stateDir = projectStateDirectory(directory);
  const filename = path.join(stateDir, 'binding.json');
  const print = (value: object, output: string) => process.stdout.write(`${json ? JSON.stringify(value) : output}\n`);
  let agent = await readLocalAgent(stateDir);
  if (action === 'start') {
    await readProjectManifestFromDirectory(directory);
    if (launcher) {
      launcher = await realpath(launcher);
      if (!(await stat(launcher)).isFile()) throw new Error(text('请指定启动独立运行账号的可执行文件。','Specify an executable that starts the isolated worker account.'));
    }
    if (!agent) {
      createAgentProcess(directory, launcher);
      for (let attempt = 0; attempt < 60 && !agent; attempt++) {
        await delay(100);
        agent = await readLocalAgent(stateDir);
      }
      if (!agent) throw new Error(text('项目后台进程启动失败。', 'The project host did not start.'));
    } else if (launcher && !agent.shared) {
      throw new Error(text('请停止当前后台进程，再指定独立运行账号。', 'Stop the active project host before configuring an isolated worker.'));
    }
    print({ running: true, shared: agent.shared }, text('项目后台进程已启动。', 'Project host is running.'));
    return 0;
  }
  if (action === 'stop') {
    if (agent) {
      await fetch(`http://127.0.0.1:${agent.port}/stop`, {
        method: 'POST', headers: { Authorization: `Bearer ${agent.key}` }, redirect: 'error', signal: AbortSignal.timeout(2000),
      });
    }
    print({ running: false }, text('项目后台进程已停止。', 'Project host stopped.'));
    return 0;
  }
  const previous = await readState<Binding>(filename);
  if (action === 'status' && !previous) {
    print({ running: !!agent, bound: false }, text('此项目尚未绑定到 Server。', 'This project is not bound to a Server.'));
    return 0;
  }
  const connection = await readOnlineConnection('project');
  if (!connection) throw new Error(text('请先运行 steamharness workspace login 登录 Server。', 'Sign in first with steamharness workspace login.'));
  const serverUrl = new URL(connection.serverUrl);
  const localDevelopment = serverUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(serverUrl.hostname);
  if (serverUrl.protocol !== 'https:' && !localDevelopment) {
    throw new Error(text('远程项目需要 HTTPS Server 或本机开发地址。', 'Remote projects require HTTPS or a local development address.'));
  }
  const server = serverUrl.origin;
  const token = connection.accessToken;
  if (action === 'status') {
    const projects = await remoteApi<Array<{id: string; name: string; url: string; online: boolean}>>(server, '', { token });
    const project = previous?.serverUrl === server ? projects.find(item => item.id === previous.id) : undefined;
    print({ running: !!agent, project }, project ? `${project.name} · ${project.online ? text('在线','Online') : text('离线','Offline')}\n${project.url}` : text('当前账户无权访问此绑定。','This account cannot access the binding.'));
    return 0;
  }
  if (action === 'revoke') {
    if (!previous || previous.serverUrl !== server || !userId) throw new Error(text('请指定已有绑定及要撤销的 --user。','Specify an existing binding and the --user to revoke.'));
    await remoteApi(server, `/${previous.id}/revoke`, { token, body: { userId } });
    print({ revoked: true }, text('已撤销远程访问。','Remote access revoked.'));
    return 0;
  }
  if (!agent) throw new Error(text('请先运行 steamharness start。','Run steamharness start first.'));
  const manifest = await readProjectManifestFromDirectory(directory);
  const key = previous?.serverUrl === server ? previous.key : randomBytes(32).toString('hex');
  const { id, ownerId } = await remoteApi<{ id: string; ownerId: string }>(server, '/register', {
    token, body: { key, definitionId: manifest.projectId, label: manifest.name.slice(0, 120), entries: manifest.entries.map(({ type, entryId }) => ({ type, entryId })), shared: agent.shared },
  });
  await writeState(filename, { id, ownerId, serverUrl: server, key } satisfies Binding);
  const invite = await remoteApi<{ id: string; url: string; code: string }>(server, `/${id}/invite`, { token, body: { userId } });
  print(invite, `${invite.url}\n${text('连接码','Connection code')} ${invite.code}`);
  return 0;
}

export function remoteHelp(): string {
  return [
    '  steamharness start [project-directory] [--shared-worker <launcher>] [--json]',
    '  steamharness stop [project-directory] [--json]',
    '  steamharness workspace remote bind [project-directory] [--user <account-id>] [--json]',
    '  steamharness workspace remote status [project-directory] [--json]',
    '  steamharness workspace remote revoke [project-directory] --user <account-id> [--json]',
  ].join('\n');
}
