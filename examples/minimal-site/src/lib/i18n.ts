// The few texts of the frontend itself (content and labels come from the CMS). Chinese for `zh*`
// languages, English otherwise; a real frontend would use its own i18n library.
import { SEARCH_MAX_LENGTH, SEARCH_MAX_TERMS, type SearchType } from '@bluepax/cms-client';

const en = {
  skip: 'Skip to content',
  menu: 'Main menu',
  languages: 'Languages',
  home: 'Home',
  notFound: 'Page not found',
  notFoundText: 'There is nothing published at this address.',
  unavailable: 'Temporarily unavailable',
  unavailableText: 'The content service cannot be reached. Please try again in a moment.',
  error: 'Something went wrong',
  backHome: 'Back to the home page',
  previewExpired: 'This preview link has expired. Open a new one from the editor.',
  previewInvalid: 'This preview link is not valid.',
  previewMissing: 'The preview link has no token.',
  preview: 'Preview',
  previewExpires: 'link valid until',
  previewChanges: 'unpublished changes',
  status: {
    draft: 'Draft',
    in_review: 'In review',
    published: 'Published',
    unpublished: 'Unpublished',
  },
  latestPosts: 'Latest posts',
  featuredPosts: 'Featured posts',
  posts: 'Posts',
  noPosts: 'No posts yet.',
  publishedOn: 'Published',
  updatedOn: 'Updated',
  by: 'By',
  keyTakeaways: 'Key takeaways',
  categories: 'Categories',
  tags: 'Tags',
  previous: 'Previous',
  next: 'Next',
  pageOf: (page: number, pages: number) => `Page ${page} of ${pages}`,
  contact: 'Contact',
  contactOffice: 'Contact this office',
  visitWebsite: 'Website',
  search: 'Search',
  searchLabel: 'Search this site',
  searchTitle: (q: string) => `Search: ${q}`,
  resultCount: (n: number) => (n === 1 ? '1 result' : `${n} results`),
  noResults: 'Nothing found. Try other words.',
  queryTooLong: `Too long: a search may have at most ${SEARCH_MAX_LENGTH} characters and ${SEARCH_MAX_TERMS} words.`,
  queryInvalid: 'Enter the words to search for.',
  searchTypes: {
    page: 'Page',
    post: 'Post',
    postCategory: 'Category',
    tag: 'Tag',
    author: 'Author',
    catalogCategory: 'Catalog category',
    catalogItem: 'Catalog item',
  } satisfies Record<SearchType, string>,
  itemCount: (n: number) => (n === 1 ? '1 item' : `${n} items`),
  noCategories: 'Nothing here yet.',
  noItems: 'No items match.',
  filters: 'Filters',
  keyword: 'Model or name',
  brand: 'Brand',
  model: 'Model',
  from: 'from',
  to: 'to',
  applyFilters: 'Apply',
  clearFilters: 'Clear',
  specifications: 'Specifications',
  applications: 'Applications',
  downloads: 'Downloads',
  relatedItems: 'Related',
  selector: 'Find a product',
  anyOption: 'Any',
  selectorSubmit: 'Show',
  matchingItems: 'Matching items',
  allCategories: 'All categories',
};

type Messages = typeof en;

const zh: Messages = {
  skip: '跳到正文',
  menu: '主菜单',
  languages: '语言',
  home: '首页',
  notFound: '页面不存在',
  notFoundText: '这个地址没有已发布的内容。',
  unavailable: '暂时无法访问',
  unavailableText: '内容服务暂时无法连接，请稍后再试。',
  error: '出错了',
  backHome: '返回首页',
  previewExpired: '预览链接已过期，请在编辑器中重新打开预览。',
  previewInvalid: '预览链接无效。',
  previewMissing: '预览链接缺少 token。',
  preview: '预览',
  previewExpires: '链接有效期至',
  previewChanges: '未发布的改动',
  status: { draft: '草稿', in_review: '待审核', published: '已发布', unpublished: '已下线' },
  latestPosts: '最新文章',
  featuredPosts: '精选文章',
  posts: '文章',
  noPosts: '还没有文章。',
  publishedOn: '发布于',
  updatedOn: '更新于',
  by: '作者',
  keyTakeaways: '要点',
  categories: '分类',
  tags: '标签',
  previous: '上一页',
  next: '下一页',
  pageOf: (page: number, pages: number) => `第 ${page} / ${pages} 页`,
  contact: '联系',
  contactOffice: '联系该分部',
  visitWebsite: '访问网站',
  search: '搜索',
  searchLabel: '搜索本站',
  searchTitle: (q: string) => `搜索：${q}`,
  resultCount: (n: number) => `共 ${n} 条结果`,
  noResults: '没有找到相关内容，换个词试试。',
  queryTooLong: `搜索词太长：最多 ${SEARCH_MAX_LENGTH} 个字符、${SEARCH_MAX_TERMS} 个词。`,
  queryInvalid: '请输入要搜索的词。',
  searchTypes: {
    page: '页面',
    post: '文章',
    postCategory: '分类',
    tag: '标签',
    author: '作者',
    catalogCategory: '目录品类',
    catalogItem: '目录项',
  },
  itemCount: (n: number) => `共 ${n} 项`,
  noCategories: '这里还没有内容。',
  noItems: '没有符合条件的条目。',
  filters: '筛选',
  keyword: '型号或名称',
  brand: '品牌',
  model: '型号',
  from: '从',
  to: '到',
  applyFilters: '应用',
  clearFilters: '清除',
  specifications: '规格',
  applications: '应用场景',
  downloads: '资料下载',
  relatedItems: '相关条目',
  selector: '选型',
  anyOption: '不限',
  selectorSubmit: '查看',
  matchingItems: '符合条件的条目',
  allCategories: '全部品类',
};

export function messages(locale: string | undefined): Messages {
  return locale?.toLowerCase().startsWith('zh') ? zh : en;
}

/** The name of a language in that language, e.g. `zh-CN` → 中文（中国）. */
export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** The name of a country or region in a language, e.g. `DE` → Germany; the code if unknown. */
export function countryName(code: string, locale: string): string {
  if (!code) return '';
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}
