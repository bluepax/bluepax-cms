// A mail server for tests, in the test process (docs/adr/0043). It speaks just enough SMTP for
// the mailer, keeps what it gets and can be told to refuse, hang up or stay silent at any command.
// Nothing ever leaves the machine. Not imported by the app.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';

export interface ReceivedMail {
  from: string;
  to: string[];
  /** Login used, if any. */
  user: string | null;
  password: string | null;
  /** Over an encrypted connection. */
  secure: boolean;
  headers: Map<string, string>;
  subject: string;
  text: string;
  html: string;
  raw: string;
}

/** A reply line, `drop` to hang up, `hang` to stay silent, or undefined for the usual answer. */
type Reply = string | undefined;

export interface FakeSmtpOptions {
  port?: number;
  /** `starttls` offers it, `tls` encrypts from the start. */
  security?: 'none' | 'starttls' | 'tls';
  certificate?: Certificate;
  /** Login that is accepted; without it none is offered. */
  login?: { user: string; password: string };
  /** Called with every command (`GREETING`, `EHLO`, `AUTH`, `MAIL`, `RCPT`, `DATA`, `MESSAGE`). */
  reply?: ((command: string, argument: string) => Reply) | undefined;
}

export interface Certificate {
  key: string;
  cert: string;
}

/** A self-signed certificate for `host`, made by openssl: no key is kept in the repository. */
export function selfSignedCertificate(host = 'localhost'): Certificate {
  const dir = mkdtempSync(join(tmpdir(), 'bluepax-smtp-'));
  try {
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
        ...['-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`],
        ...['-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
      ],
      { stdio: 'ignore' },
    );
    return {
      key: readFileSync(join(dir, 'key.pem'), 'utf8'),
      cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Decodes RFC 2047 words, as subjects with Chinese text are sent. */
function decodeWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/(?:=\?utf-8\?[bq]\?[^?]*\?=)+/gi, (words) =>
      Buffer.concat(
        [...words.matchAll(/=\?utf-8\?([bq])\?([^?]*)\?=/gi)].map(([, encoding, text]) =>
          encoding!.toLowerCase() === 'b'
            ? Buffer.from(text!, 'base64')
            : quotedPrintable(text!.replace(/_/g, ' ')),
        ),
      ).toString('utf8'),
    );
}

function quotedPrintable(text: string): Buffer {
  return Buffer.from(
    text
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    'latin1',
  );
}

function split(part: string): { headers: Map<string, string>; body: string } {
  const end = part.indexOf('\r\n\r\n');
  const headers = new Map<string, string>();
  for (const line of part
    .slice(0, end)
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n')) {
    const colon = line.indexOf(':');
    headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body: part.slice(end + 4) };
}

function decodeBody({ headers, body }: ReturnType<typeof split>): string {
  const encoding = headers.get('content-transfer-encoding')?.toLowerCase();
  const data =
    encoding === 'base64'
      ? Buffer.from(body, 'base64')
      : encoding === 'quoted-printable'
        ? quotedPrintable(body)
        : Buffer.from(body, 'latin1');
  return data.toString('utf8').replace(/\r\n/g, '\n');
}

function parse(raw: string): Pick<ReceivedMail, 'headers' | 'subject' | 'text' | 'html'> {
  const mail = split(raw);
  const boundary = /boundary="?([^";]+)"?/.exec(mail.headers.get('content-type') ?? '')?.[1];
  const parts = boundary
    ? mail.body
        .split(`--${boundary}`)
        .slice(1, -1)
        .map((part) => split(part.replace(/^\r\n/, '').replace(/\r\n$/, '')))
    : [mail];
  const of = (type: string) => {
    const part = parts.find((p) => p.headers.get('content-type')?.startsWith(type));
    return part ? decodeBody(part) : '';
  };
  return {
    headers: mail.headers,
    subject: decodeWords(mail.headers.get('subject') ?? ''),
    text: of('text/plain'),
    html: of('text/html'),
  };
}

export class FakeSmtp {
  readonly mails: ReceivedMail[] = [];
  /** Connections accepted so far. */
  connections = 0;
  /** Every command received, in order, without its argument. */
  readonly commands: string[] = [];
  options: FakeSmtpOptions;
  #server: Server | undefined;
  readonly #sockets = new Set<Socket>();

  constructor(options: FakeSmtpOptions = {}) {
    this.options = options;
  }

  async start(): Promise<number> {
    const { security, certificate } = this.options;
    this.#server =
      security === 'tls'
        ? createTlsServer({ ...certificate! }, (socket) => this.#accept(socket, true))
        : createServer((socket) => this.#accept(socket, false));
    // Handshakes that a client refuses are part of the tests.
    this.#server.on('tlsClientError', () => {});
    await new Promise<void>((resolve) => {
      this.#server!.listen(this.options.port ?? 0, '127.0.0.1', resolve);
    });
    return (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise((resolve) => this.#server?.close(resolve) ?? resolve(undefined));
  }

  #accept(socket: Socket, secure: boolean): void {
    this.connections += 1;
    this.#track(socket);
    if (this.#answer(socket, 'GREETING', '', '220 fake ESMTP')) this.#talk(socket, secure);
  }

  #track(socket: Socket): void {
    this.#sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => this.#sockets.delete(socket));
  }

  /** Sends the usual answer, or what the test wants instead; true when it was the usual one. */
  #answer(socket: Socket, command: string, argument: string, usual: string): boolean {
    const reply = this.options.reply?.(command, argument);
    if (reply === 'drop') socket.destroy();
    else if (reply !== 'hang') socket.write(`${reply ?? usual}\r\n`);
    return reply === undefined;
  }

  #talk(socket: Socket, secure: boolean): void {
    let buffer = '';
    let reading = false;
    let login: { user: string; password: string } | null = null;
    /** Lines of AUTH LOGIN still to come. */
    let steps: string[] | null = null;
    let from = '';
    let to: string[] = [];

    const finishLogin = (user: string, password: string) => {
      const wanted = this.options.login;
      const ok = wanted?.user === user && wanted.password === password;
      if (this.#answer(socket, 'AUTH', user, ok ? '235 ok' : '535 5.7.8 bad login') && ok) {
        login = { user, password };
      }
    };

    const command = (line: string) => {
      if (steps) {
        steps.push(Buffer.from(line, 'base64').toString());
        if (steps.length === 1) return void socket.write('334 UGFzc3dvcmQ6\r\n');
        const [user, password] = steps;
        steps = null;
        return finishLogin(user!, password!);
      }
      const [word = '', ...rest] = line.split(' ');
      const name = word.toUpperCase();
      const argument = rest.join(' ');
      this.commands.push(name);
      switch (name) {
        case 'EHLO': {
          const features = [
            'fake',
            ...(this.options.security === 'starttls' && !secure ? ['STARTTLS'] : []),
            ...(this.options.login ? ['AUTH PLAIN LOGIN'] : []),
          ];
          const usual = features.map((f, i) => `250${i < features.length - 1 ? '-' : ' '}${f}`);
          return void this.#answer(socket, 'EHLO', argument, usual.join('\r\n'));
        }
        case 'STARTTLS': {
          if (this.options.security !== 'starttls' || secure) {
            return void socket.write('502 5.5.1 not implemented\r\n');
          }
          socket.write('220 go ahead\r\n');
          socket.removeAllListeners('data');
          const upgraded = new TLSSocket(socket, { isServer: true, ...this.options.certificate! });
          this.#track(upgraded);
          return this.#talk(upgraded, true);
        }
        case 'AUTH': {
          const [method, initial] = argument.split(' ');
          if (method?.toUpperCase() === 'PLAIN' && initial) {
            const [, user, password] = Buffer.from(initial, 'base64').toString().split('\0');
            return finishLogin(user!, password!);
          }
          steps = [];
          return void socket.write('334 VXNlcm5hbWU6\r\n');
        }
        case 'MAIL':
          from = /<([^>]*)>/.exec(argument)?.[1] ?? '';
          to = [];
          return void this.#answer(socket, 'MAIL', from, '250 ok');
        case 'RCPT': {
          const address = /<([^>]*)>/.exec(argument)?.[1] ?? '';
          if (this.#answer(socket, 'RCPT', address, '250 ok')) to.push(address);
          return;
        }
        case 'DATA':
          reading = this.#answer(socket, 'DATA', '', '354 go on');
          return;
        case 'QUIT':
          socket.end('221 bye\r\n');
          return;
        default:
          socket.write('250 ok\r\n');
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        if (reading) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const raw = buffer.slice(0, end + 2).replace(/^\.\./gm, '.');
          buffer = buffer.slice(end + 5);
          reading = false;
          if (this.#answer(socket, 'MESSAGE', raw, '250 queued')) {
            this.mails.push({
              from,
              to,
              user: login?.user ?? null,
              password: login?.password ?? null,
              secure,
              raw,
              ...parse(raw),
            });
          }
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        command(line);
      }
    });
  }
}
