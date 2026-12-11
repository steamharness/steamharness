import { createElement } from 'react';

export function createMarkdownAnchor(DocumentAnchor) {
  return function MarkdownAnchor({ 'data-noBrokenLinkCheck': asset, children, ...props }) {
    // The MDX loader marks file imports. Keep their URL byte-for-byte instead
    // of applying document-route normalization such as a trailing slash.
    return createElement(asset ? 'a' : DocumentAnchor, props, children);
  };
}
