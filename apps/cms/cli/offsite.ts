// Entry of the restore helper for the off-site backups (docs/adr/0032). Built into the image as
// build/cli/offsite.js by vite.cli.config.ts, with everything it needs bundled:
//   docker compose run --rm --no-deps -e … cms node build/cli/offsite.js list
// See offsite-commands.ts for the commands and the environment they read.
import { runOffsiteCli } from './offsite-commands.ts';

process.exitCode = await runOffsiteCli(process.argv.slice(2), process.env, {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
