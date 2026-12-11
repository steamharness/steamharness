const site = new URL(process.env.STEAMHARNESS_DOCS_URL || 'https://docs.steamharness.yuhe.space');
if (process.env.GITHUB_ACTIONS === 'true') site.protocol = 'https:';
const prefix = (process.env.STEAMHARNESS_DOCS_BASE_PATH || '').replace(/^\/+|\/+$/gu, '');

export default {
  title: 'SteamHarness',
  url: site.origin,
  baseUrl: prefix ? `/${prefix}/` : '/',
  trailingSlash: true,
  favicon: 'brand/favicon.png',
  staticDirectories: ['.content/images'],
  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
  markdown: { hooks: { onBrokenMarkdownLinks: 'throw' } },
  i18n: {
    defaultLocale: 'zh-Hans',
    locales: ['zh-Hans', 'en'],
    localeConfigs: { 'zh-Hans': { label: '简体中文', htmlLang: 'zh-CN' }, en: { label: 'English' } },
  },
  presets: [['classic', { docs: false, blog: false, pages: false }]],
  plugins: [
    './plugins/public-docs.mjs',
    [
      '@easyops-cn/docusaurus-search-local',
      {
        hashed: true,
        docsRouteBasePath: '/',
        docsDir: '.content',
        language: ['zh', 'en'],
        indexBlog: false,
        indexPages: false,
      },
    ],
  ],
  themeConfig: {
    colorMode: { respectPrefersColorScheme: true },
    image: 'brand/steamharness-icon.svg',
    navbar: {
      title: 'SteamHarness',
      logo: { alt: 'SteamHarness', src: 'brand/steamharness-icon.svg' },
      items: [
        { type: 'docSidebar', sidebarId: 'guidesSidebar', label: 'Guides', position: 'left' },
        { type: 'docSidebar', sidebarId: 'referenceSidebar', label: 'Reference', position: 'left' },
        { type: 'docSidebar', sidebarId: 'releasesSidebar', label: 'Releases', position: 'left' },
        { type: 'localeDropdown', position: 'right' },
        { href: 'https://github.com/steamharness/steamharness', label: 'GitHub', position: 'right' },
      ],
    },
  },
};
