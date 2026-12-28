import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({
      compilerOptions: {
        // Svelte 5.62 deprecates `{@const}`. It still works; until the components are migrated, the
        // warning must not fail svelte-check (--fail-on-warnings).
        warningFilter: ({ code }) => code !== 'const_tag_deprecated',
        // Runes mode for this app's components, not for libraries.
        runes: ({ filename }) =>
          filename.split(/[/\\]/).includes('node_modules') ? undefined : true,
      },
      // A Node.js server; set ORIGIN to the frontend's public URL in production.
      adapter: adapter(),
    }),
  ],
});
