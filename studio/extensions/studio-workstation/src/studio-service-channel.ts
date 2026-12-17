import * as vscode from 'vscode';
import { studioProtocols } from '../../../../shared/server-auth/index';
import { publicServiceUrls, type ServiceChannel } from '../../../../shared/service-urls/index';

declare const __STEAMHARNESS_SERVICE_CHANNEL__: ServiceChannel;
const buildChannel = typeof __STEAMHARNESS_SERVICE_CHANNEL__ === 'undefined' ? 'dev' : __STEAMHARNESS_SERVICE_CHANNEL__;

// The running product owns the sign-in protocol. A later build can replace
// the shared extension on disk before the next window loads it.
const scheme = vscode.env?.uriScheme;
export const studioAuthChannel: ServiceChannel = scheme === studioProtocols.dev ? 'dev'
  : scheme === studioProtocols.main ? 'main' : buildChannel;
export const DEFAULT_STEAMHARNESS_SERVER_URL = publicServiceUrls(studioAuthChannel).server;
