import MDXComponents from "@theme-original/MDXComponents";
import { createMarkdownAnchor } from "@site/src/components/MarkdownAnchor.mjs";
import {
  Card,
  Columns,
  Note,
  Step,
  Steps,
  Tab,
  Tabs,
  Warning,
} from "@site/src/components/MintCompat";

export default {
  ...MDXComponents,
  a: createMarkdownAnchor(MDXComponents.a),
  Card,
  Columns,
  Note,
  Step,
  Steps,
  Tab,
  Tabs,
  Warning,
};
