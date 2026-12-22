import { defineModule } from '@bluepax/core';

/** Create posts and language versions, edit them, submit them for review. */
export const POSTS_EDIT = 'posts.edit';
/** Publish and take offline, change the publication date. */
export const POSTS_PUBLISH = 'posts.publish';
/** Delete a language version or a whole post. */
export const POSTS_DELETE = 'posts.delete';
/** Create, edit and delete post categories and tags. */
export const POSTS_TAXONOMY = 'posts.taxonomy';
/** Create, edit and delete authors. */
export const POSTS_AUTHORS = 'posts.authors';

// posts module (chapter 4): posts per content language with status and SEO fields, post
// categories, tags and authors (docs/adr/0010). Editors have every content action. Scheduled
// publishing, working copies and revisions follow in M2, `/feed` with `seo` (docs/adr/0012).
export const postsModule = defineModule({
  id: 'posts',
  version: '1.0.0',
  // Covers, avatars, images in the body and OG images are media items (docs/adr/0008).
  dependsOn: ['media'],
  migrations: 'posts',
  permissions: [
    { name: POSTS_EDIT, kind: 'content' },
    { name: POSTS_PUBLISH, kind: 'content' },
    { name: POSTS_DELETE, kind: 'content' },
    { name: POSTS_TAXONOMY, kind: 'content' },
    { name: POSTS_AUTHORS, kind: 'content' },
  ],
  // One entry "文章": it opens the first section the user may use (see adminMenu), so a role
  // with only the categories and tags, or only the authors, still finds its pages.
  menu: [
    { label: 'nav_posts', href: '/posts', permission: POSTS_EDIT },
    { label: 'nav_posts', href: '/posts/categories', permission: POSTS_TAXONOMY },
    { label: 'nav_posts', href: '/posts/authors', permission: POSTS_AUTHORS },
  ],
  endpoints: [
    { method: 'GET', path: '/delivery/v1/posts' },
    { method: 'GET', path: '/delivery/v1/posts/{slug}' },
    { method: 'GET', path: '/delivery/v1/post-categories' },
    { method: 'GET', path: '/delivery/v1/tags' },
    { method: 'GET', path: '/delivery/v1/authors' },
    { method: 'GET', path: '/delivery/v1/authors/{slug}' },
  ],
  // Posts on publish, unpublish and delete; categories, tags and authors on every saved change
  // and delete (they have no status); see docs/adr/0022.
  webhookEvents: [
    'content.published',
    'content.unpublished',
    'content.deleted',
    'content.slug_changed',
  ],
});
