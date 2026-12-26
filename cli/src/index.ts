import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { i18n, translateSteamHarnessError } from "@steamharness/i18n";
import { prepareCliInvocation } from "./locale";
import { registerStudioRuntime } from "./studio-runtime";
import { formatOnlineHelp } from './online';

export async function main(argv = process.argv.slice(2)): Promise<number> {
  registerStudioRuntime();
  if (argv[0] === "__openai-responses-runner") {
    const { isolateOpenAIRunnerStdout } = await import("./openai-runner-stdio");
    const writeProtocolLine = isolateOpenAIRunnerStdout();
    const { register } = await import("tsx/esm/api");
    register();
    const runner = await import("./openai-responses-runner");
    return runner.main({ writeProtocolLine });
  }

  if (argv[0] === '__remote-project-agent' || argv[0] === '__remote-project-worker') {
    const { register } = await import('tsx/esm/api');
    register();
    const remote = await import('./remote/agent');
    return argv[0] === '__remote-project-worker' ? remote.runWorker() : remote.runAgent(argv[1]!, argv[2]);
  }
  const prepared = prepareCliInvocation(argv);
  argv = prepared.argv;
  if (argv[0] === '__local-project-host' && argv[1] === 'local') return (await import('./host/transport')).serve(argv[1]);
  if (['deps','task','host'].includes(argv[0] ?? '')) return (await import('./host/commands')).hostCommand(argv);
  if (argv[0] === "release") return (await import("./release/index")).main(argv.slice(1));


  if (argv[0] === "configuration") return (await import("./configuration")).main(argv.slice(1));

  if (argv[0] === "web") {
    const webCli = await import("./web");
    return webCli.main(argv.slice(1));
  }

  if (argv[0] === 'start' || argv[0] === 'stop' || argv[0] === 'workspace' && argv[1] === 'remote') {
    const { remoteCommand } = await import('./remote/commands');
    return argv[0] === 'workspace' ? remoteCommand(argv[2] ?? 'help', argv.slice(3)) : remoteCommand(argv[0], argv.slice(1));
  }
  if (argv[0] === "workspace") {
    const workspaceCli = await import("./workspace");
    await workspaceCli.main(argv.slice(1), { localeInitialized: true });
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  }

  if (argv[0] === "mcp") {
    const mcpCli = await import("./mcp");
    return mcpCli.main(argv.slice(1));
  }

  if (
    argv.length === 0 ||
    argv[0] === "help" ||
    argv[0] === "--help" ||
    argv[0] === "-h"
  ) {
    const { remoteHelp } = await import('./remote/commands');
    const { hostHelp } = await import('./host/commands');
    process.stdout.write(`${formatHelp()}\n${hostHelp()}\n${remoteHelp()}\n${formatOnlineHelp()}\n`);
    return 0;
  }

  const { register } = await import("tsx/esm/api");
  register();
  const localCli = await import("./local");
  return localCli.main(argv, { localeInitialized: true });
}

function formatHelp(): string {
  return `${i18n.t("rootHelp", { ns: "cli" })}\n\n  steamharness release [directory] [--json]\n  steamharness run|json|web [directory] --release\n\n  steamharness configuration [project-directory] < request.json  ${i18n.language.startsWith('zh') ? '读取或管理项目配置' : 'Read or manage project configurations'}\n  steamharness web [project-directory]  ${i18n.language.startsWith('zh') ? '\u5728\u6d4f\u89c8\u5668\u6253\u5f00\u672c\u5730\u9879\u76ee' : 'Open a local project in a browser'}`;
}

/**
 * Whether this module is the process entry point.
 *
 * `path.resolve` alone is not enough. A package manager that links packages
 * into a store — pnpm, and anything else that symlinks `node_modules/<name>` —
 * reaches this file through a symlink, while Node resolves an ESM module URL to
 * the real path, so the two never match and the CLI exits silently at exit code
 * 0 having done nothing. Compare both forms: the resolved one is for the linked
 * invocation, the unresolved one for `--preserve-symlinks` and for embedded
 * runners whose entry path is not on disk.
 */
function isCliEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const absolute = path.resolve(entry);
  const candidates = new Set([absolute]);
  try {
    candidates.add(realpathSync(absolute));
  } catch {
    // A path that cannot be resolved keeps only its own form.
  }
  return [...candidates].some((candidate) => import.meta.url === pathToFileURL(candidate).href);
}

if (isCliEntryPoint()) {
  main().then((exitCode) => {
    process.exitCode = exitCode;
  }).catch((error: unknown) => {
    console.error(translateSteamHarnessError(error));
    process.exitCode = 1;
  });
}
