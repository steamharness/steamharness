import { createElement, useEffect, useRef } from 'react';
import { mount } from './mount.js';

export function BoardView({entryId, taskId}) {
  const root = useRef(null);
  useEffect(() => mount(root.current, entryId, taskId), [entryId, taskId]);
  return createElement('div', {ref: root, style: {height: '100%'}});
}
