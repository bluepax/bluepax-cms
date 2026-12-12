// Builds the restore helper for the off-site backups (cli/offsite.ts, docs/adr/0032) into
// build/cli/offsite.js after the app's own build. Everything it imports is bundled, the workspace
// packages (TypeScript sources) included, so the file runs with plain Node in the image.
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: 'cli/offsite.ts',
    outDir: 'build/cli',
    emptyOutDir: true,
    target: 'node24',
    minify: false,
    rolldownOptions: { output: { entryFileNames: 'offsite.js' } },
  },
  ssr: { noExternal: true, target: 'node' },
});
