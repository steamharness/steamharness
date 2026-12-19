import { createElement, useEffect, useRef } from 'react';
import type { BotLayout } from 'steamharness';
import { connect } from './connect';

export function BotChat({ entryId, conversationId, mode = 'conversation' }: {
  entryId: string; conversationId: string; mode?: BotLayout;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => connect(root.current!, entryId, conversationId, mode), [entryId, conversationId, mode]);
  return createElement('div', { ref: root, style: { height: '100%', minHeight: 0 } });
}
