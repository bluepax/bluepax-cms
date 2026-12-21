// Creates the development bucket on the local S3 emulator of deploy/dev/compose.yaml (versitygw,
// docs/adr/0027) and makes it publicly readable, like an R2 bucket behind its public domain.
//   pnpm --filter @bluepax/storage dev:bucket [name]   (default name: bluepax-dev)
// Then enter in "媒体库 → 存储设置": any 32-hex Account ID, the bucket name, Access Key ID
// `bluepax`, Secret `bluepax-dev-secret` and the printed public URL; the dev server needs
// BLUEPAX_R2_ENDPOINT=http://127.0.0.1:7070 in .env.
import { createTestBucket, s3TestServer } from '../src/testing.ts';

const server = s3TestServer({
  ...process.env,
  TEST_S3_ENDPOINT: process.env.TEST_S3_ENDPOINT ?? 'http://127.0.0.1:7070',
});
const bucket = await createTestBucket(server!, process.argv[2] ?? 'bluepax-dev', { exact: true });
console.log(`bucket ${bucket.name} is ready; public URL ${bucket.publicBaseUrl}`);
