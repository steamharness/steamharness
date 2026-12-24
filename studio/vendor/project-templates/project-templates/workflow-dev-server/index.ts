import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { RuntimeApi } from 'steamharness/runtime-api';

const steamharness = (globalThis as unknown as { steamharness: RuntimeApi }).steamharness;
const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const demoServerScript = path.join(projectRoot, 'dev-server.mjs');

interface DevServerInput {
  port: number;
  command: string;
  workdir: string;
}

const devServerNode = steamharness.createProcessNode<DevServerInput>({
  name: 'dev-server',
  title: input => (input.command ? `Dev Server · ${input.command}` : `Local Web Dev Server (:${input.port})`),
  command: input => (input.command ? input.command : process.execPath),
  args: input => (input.command ? [] : [demoServerScript, '--port', String(input.port)]),
  cwd: input => input.workdir || projectRoot,
  env: input => ({
    PORT: String(input.port),
    FORCE_COLOR: '1',
  }),
  shell: input => Boolean(input.command),
  persistent: true,
});

const devServerWorkflow = steamharness.defineProject({
  name: 'dev-server-workflow',
  async run(input: DevServerInput, context) {
    const { output } = await steamharness.runStreamNode(devServerNode, input, context);
    return output ?? steamharness.createOutputPayload({ items: [] });
  },
});

export const executor = steamharness.defineExecutor({
  projectType: 'workflow',
  defaultEntrypoint: 'dev',
  entrypoints: [
    steamharness.defineEntrypoint({
      id: 'dev',
      title: 'Start Local Web Dev Server',
      description: 'Continuously runs a local web dev server (built-in demo or custom npm run dev) with live streaming logs until stopped.',
      workflow: devServerWorkflow,
      params: [
        {
          name: 'port',
          flag: '--port',
          label: 'Port',
          type: 'number',
          defaultValue: '4173',
          description: 'Port for the built-in demo server (also passed as PORT to custom commands).',
        },
        {
          name: 'command',
          flag: '--command',
          label: 'Custom command (optional)',
          type: 'string',
          defaultValue: '',
          description: 'Leave blank to start the built-in web dev server, or enter e.g. npm run dev.',
        },
        {
          name: 'workdir',
          flag: '--workdir',
          label: 'Project directory (optional)',
          type: 'string',
          defaultValue: '',
          description: 'Working directory when running a custom command such as npm run dev.',
        },
      ],
      createInput: ({ paramValues }) => {
        const parsedPort = paramValues.port === undefined || paramValues.port === '' ? 4173 : Number(paramValues.port);
        return {
          port: Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4173,
          command: String(paramValues.command ?? '').trim(),
          workdir: String(paramValues.workdir ?? '').trim(),
        };
      },
    }),
  ],
});
