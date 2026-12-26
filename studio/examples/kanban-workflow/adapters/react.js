import { createElement, useEffect, useRef } from 'react';
import { mount } from './mount.js';

export function RunView({entryId, runId}) {
  const root = useRef(null);
  useEffect(() => mount(root.current, entryId, runId), [entryId, runId]);
  return createElement('div', {ref: root, style: {height: '100%'}});
}
