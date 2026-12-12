// End-to-end tests: the MCP server runs in-process against a mock IMAP server (hoodiecrow-imap)
// and a capturing SMTP server (smtp-server). Two IMAP layouts are covered:
//   gmail - "/" separator, [Gmail]/... special-use folders, UIDPLUS and MOVE
//   plain - "." separator, INBOX.Drafts/Sent/Trash, no SPECIAL-USE, UIDPLUS or MOVE
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { SMTPServer } from 'smtp-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, loadConfig, sentCopySkipped, buildRaw, sendMessage, SERVER_ID_NAME_CHARS, VERSION } from '../server.js';

const require = createRequire(import.meta.url);
const hoodiecrow = require('hoodiecrow-imap');

// 30 INBOX messages: UID i, dated 2026-01-i, even ones read.
function inbox() {
  const messages = [];
  for (let i = 1; i <= 30; i++) {
    const day = String(i).padStart(2, '0');
    messages.push({
      raw:
        `From: Sender ${i} <sender${i}@example.com>\r\nTo: me@example.com\r\nSubject: Message ${i}\r\n` +
        `Message-ID: <msg${i}@example.com>\r\nDate: ${new Date(`2026-01-${day}T12:00:00Z`).toUTCString()}\r\n` +
        (i === 3 ? 'Reply-To: Replies <replies@example.com>\r\nReferences: <root@example.com> <parent@example.com>\r\n' : '') +
        (i === 5 ? 'Content-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <b>world</b> ' + 'x'.repeat(500) + '</p>' : `\r\nBody of message ${i}. ` + 'y'.repeat(i === 4 ? 5000 : 10)),
      flags: i % 2 === 0 ? ['\\Seen'] : [],
      internaldate: new Date(`2026-01-${day}T12:00:00Z`),
    });
  }
  // A message another client flagged \Deleted but never expunged: must survive every operation.
  messages.push({ raw: 'Subject: pending purge\r\nMessage-ID: <pending@example.com>\r\n\r\nkeep me', flags: ['\\Deleted'] });
  return { messages };
}

// Messages that real mailboxes contain and the INBOX fixture doesn't.
const BIG_BODY = 'z'.repeat(120000);
// One more code point than a reply quotes, each outside the BMP (two UTF-16 code units): base64, so the raw is ASCII.
const ASTRAL_BODY = Buffer.from('\u{1F600}'.repeat(50001)).toString('base64').replace(/.{76}/g, '$&\r\n');
function oddFolder() {
  return {
    messages: [
      // UID 1: an unparsable Date header (common in spam and old clients)
      { raw: 'From: a@example.com\r\nSubject: bad date\r\nDate: soon\r\nMessage-ID: <bad@example.com>\r\n\r\nx' },
      // UID 2: a Reply-To whose display name looks like another address
      {
        raw:
          'From: Original <a@original.example>\r\nReply-To: "X, Y <evil@attacker.example>" <a@original.example>\r\n' +
          'Subject: tricky name\r\nMessage-ID: <tricky@example.com>\r\n\r\nhello',
      },
      // UID 3: a body larger than the max_chars ceiling
      { raw: `Subject: huge\r\nMessage-ID: <huge@example.com>\r\n\r\n${BIG_BODY}` },
      // UIDs 4-9: originals for reply_all and quoting. The owner is me@example.com (EMAIL_FROM) and, in the replies
      // tests, alias@example.com (SMTP_USER), in any case.
      {
        raw:
          'From: Sam <sam@example.com>\r\nReply-To: Sam Lists <sam.reply@example.com>\r\n' +
          'To: Me <ME@Example.com>, Alice <alice@example.com>, sam.reply@example.com\r\n' +
          'Cc: alias@example.com, Bob <bob@example.com>, ALICE@example.com, Carol <carol@example.com>\r\n' +
          'Subject: plans\r\nDate: Tue, 02 Jun 2026 09:30:00 +0000\r\nMessage-ID: <plans@example.com>\r\n\r\n' +
          'Line one\r\n\r\nLine three\r\n',
      },
      {
        raw:
          'From: Sam <sam@example.com>\r\nTo: me@example.com\r\nSubject: html original\r\n' +
          'Date: Tue, 02 Jun 2026 09:30:00 +0000\r\nMessage-ID: <htmlorig@example.com>\r\nMIME-Version: 1.0\r\n' +
          'Content-Type: multipart/alternative; boundary="b1"\r\n\r\n' +
          '--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nWatch <script>alert(1)</script> & "this"\r\n' +
          '--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n' +
          '<p>ORIGINAL-HTML-MARKER <img src="http://tracker.example/x.png"></p>\r\n--b1--\r\n',
      },
      {
        raw:
          'From: Me <me@example.com>\r\nTo: ME@example.com\r\nCc: Dave <dave@example.com>, Erin <erin@example.com>\r\n' +
          'Subject: from me\r\nMessage-ID: <fromme@example.com>\r\n\r\nnote\r\n',
      },
      {
        raw:
          'From: me@example.com\r\nTo: alias@example.com\r\nCc: Me <ME@EXAMPLE.COM>\r\n' +
          'Subject: all me\r\nMessage-ID: <allme@example.com>\r\n\r\nnote\r\n',
      },
      {
        raw:
          'From: long@example.com\r\nSubject: long original\r\nMessage-ID: <long@example.com>\r\n\r\n' +
          `${'q'.repeat(99)}\r\n`.repeat(600),
      },
      {
        raw:
          'From: Original <a@original.example>\r\n' +
          'To: "X, Y <evil@attacker.example>" <to@original.example>, Me <me@example.com>\r\n' +
          'Cc: "Z <evil2@attacker.example>, W" <cc@original.example>\r\n' +
          'Subject: tricky all\r\nMessage-ID: <trickyall@example.com>\r\n\r\nhello\r\n',
      },
      // UID 10: a long original outside the BMP, for the quote's cap in code points
      {
        raw:
          'From: astral@example.com\r\nSubject: astral original\r\nMessage-ID: <astral@example.com>\r\nMIME-Version: 1.0\r\n' +
          `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${ASTRAL_BODY}\r\n`,
      },
    ],
  };
}

const LAYOUTS = {
  gmail: {
    plugins: ['SPECIAL-USE', 'UIDPLUS', 'MOVE'],
    storage: () => ({
      INBOX: inbox(),
      '': {
        separator: '/',
        folders: {
          '[Gmail]': {
            flags: ['\\Noselect'],
            folders: {
              Drafts: { 'special-use': '\\Drafts' },
              'Sent Mail': { 'special-use': '\\Sent' },
              Trash: { 'special-use': '\\Trash' },
            },
          },
          Archive: {},
          Odd: oddFolder(),
        },
      },
    }),
    drafts: '[Gmail]/Drafts',
    sent: '[Gmail]/Sent Mail',
    trash: '[Gmail]/Trash',
    archive: 'Archive',
    odd: 'Odd',
  },
  plain: {
    plugins: [],
    storage: () => ({
      INBOX: inbox(),
      'INBOX.': {
        separator: '.',
        folders: {
          Drafts: { messages: [{ raw: 'Subject: other draft\r\n\r\nx', flags: ['\\Draft', '\\Deleted'] }] },
          Sent: {},
          Trash: {},
          Archive: {},
          Odd: oddFolder(),
        },
      },
    }),
    drafts: 'INBOX.Drafts',
    sent: 'INBOX.Sent',
    trash: 'INBOX.Trash',
    archive: 'INBOX.Archive',
    odd: 'INBOX.Odd',
  },
};

async function startImap(layout, extraPlugins = []) {
  const server = hoodiecrow({ storage: LAYOUTS[layout].storage(), plugins: [...LAYOUTS[layout].plugins, ...extraPlugins] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/**
 * A capturing SMTP server. rejectData refuses every message at DATA; rejectRcpt lists addresses refused at RCPT TO
 * (550); onMessage runs before a message is accepted.
 * starttls offers STARTTLS and secure starts in TLS (both with smtp-server's built-in certificate); auths records each
 * AUTH and whether the connection was encrypted then.
 */
async function startSmtp({ rejectData = false, rejectRcpt = [], onMessage, starttls = false, secure = false } = {}) {
  const received = [];
  const auths = [];
  const server = new SMTPServer({
    secure,
    authOptional: true,
    allowInsecureAuth: true,
    disabledCommands: starttls ? [] : ['STARTTLS'],
    logger: false,
    onAuth(auth, session, cb) {
      auths.push({ user: auth.username, secure: session.secure });
      cb(null, { user: auth.username });
    },
    onRcptTo(address, session, cb) {
      if (rejectRcpt.includes(address.address)) return cb(Object.assign(new Error('No such user'), { responseCode: 550 }));
      cb();
    },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        if (rejectData) return cb(Object.assign(new Error('Message refused'), { responseCode: 554 }));
        onMessage?.();
        received.push({ envelope: session.envelope, raw: Buffer.concat(chunks).toString() });
        cb();
      });
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, received, auths, port: server.server.address().port };
}

/**
 * A bare SMTP server for the failures smtp-server can't stage: 'drop-after-data' reads the whole message (through the
 * final ".") and drops the connection without a reply; 'drop-before-data' drops it on DATA; 'refuse-rcpt' answers
 * RCPT TO with 550. `messages` counts the whole messages that arrived.
 */
async function startFailingSmtp(fail) {
  const state = { messages: 0, commands: [] };
  const server = createNetServer((socket) => {
    let buf = '';
    let inData = false;
    socket.on('error', () => {});
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end === -1) return;
          buf = buf.slice(end + 5);
          inData = false;
          state.messages++;
          if (fail === 'drop-after-data') return void socket.destroy();
          socket.write('250 OK\r\n');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i === -1) return;
        const verb = buf.slice(0, i).split(' ')[0].toUpperCase();
        buf = buf.slice(i + 2);
        state.commands.push(verb);
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 test\r\n');
        else if (verb === 'RCPT') socket.write(fail === 'refuse-rcpt' ? '550 No such user\r\n' : '250 OK\r\n');
        else if (verb === 'DATA') {
          if (fail === 'drop-before-data') return void socket.destroy();
          inData = true;
          socket.write('354 Go ahead\r\n');
        } else if (verb === 'QUIT') return void socket.end('221 Bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, state, port: server.address().port };
}

async function connectMcp(env) {
  const server = createServer(loadConfig(env));
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  if (res.isError) return { error: text };
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** `s` as a literal inside a RegExp: every character RegExp treats specially is escaped. */
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** `s` cut after 80 grapheme clusters (an emoji or an accented letter is never split), "..." marking a cut. */
function cut80(s) {
  let n = 0;
  // The segments are found as the loop asks for them, so a long string is never split whole.
  for (const { index } of GRAPHEMES.segment(s)) {
    if (n++ === 80) return `${s.slice(0, index)}...`;
  }
  return s;
}

/**
 * An argument as a failure message shows it: a string JSON-quoted and a number or bigint as written (`-0` as -0, a
 * bigint with its n), each cut at 80 grapheme clusters before escaping; a boolean or undefined as itself. null,
 * arrays, objects, functions and symbols are shown only by kind: an object or function could carry a user toString
 * that throws while the message is built, and a symbol can't be put in a template string. String(v) is reached only
 * for undefined, number, bigint and boolean.
 */
function showArg(v) {
  if (typeof v === 'string') return JSON.stringify(cut80(v));
  if (v === null) return '<null>';
  if (Array.isArray(v)) return '<array>';
  if (typeof v === 'object' || typeof v === 'function' || typeof v === 'symbol') return `<${typeof v}>`;
  if (typeof v === 'bigint') return `${cut80(String(v))}n`;
  if (typeof v === 'number') return cut80(Object.is(v, -0) ? '-0' : String(v));
  return String(v);
}

/**
 * A description quotes a flagged result as `<field> of "<key>"`, where the key is the value up to its parenthetical
 * advice, " (…)" (server.js's quotedKey). Pins that the tool's description quotes exactly one key for the field, and
 * that the key is the start of the value. Only for the 'flagged-deleted' entry of SOURCE_MESSAGES/OLD_DRAFT_MESSAGES:
 * the 'removed' and 'not-flagged' values are quoted by no description, and delete_email's permanent branch messages
 * are in no map.
 */
async function assertQuotesValue(mcp, tool, field, value) {
  const found = (await mcp.listTools()).tools.find((t) => t.name === tool);
  assert.ok(found, `${tool} must be in the tool list`);
  assert.ok(typeof field === 'string' && typeof value === 'string', `${tool}: field and value must be strings, got field ${showArg(field)} and value ${showArg(value)}`);
  const escaped = escapeRegExp(field);
  const hits = [...found.description.matchAll(new RegExp(`${escaped} of "([^"]+)"`, 'g'))];
  assert.equal(hits.length, 1, `${tool}'s description must quote the flagged ${field} exactly once; found ${hits.length}: ${JSON.stringify(hits.map((m) => m[1]))}`);
  const key = hits[0][1];
  assert.ok(value.startsWith(`${key} (`), `${tool}: the quoted ${field} "${key}" is the real value up to " ("; got ${showArg(value)}`);
}

async function inspect(port, folder) {
  const c = new ImapFlow({ host: '127.0.0.1', port, secure: false, auth: { user: 'testuser', pass: 'testpass' }, logger: false });
  await c.connect();
  try {
    await c.mailboxOpen(folder, { readOnly: true });
    const out = [];
    const status = await c.status(folder, { messages: true });
    if (status.messages) {
      for await (const m of c.fetch('1:*', { uid: true, flags: true, source: true })) {
        out.push({ uid: m.uid, flags: [...m.flags], parsed: await simpleParser(m.source), raw: m.source.toString() });
      }
    }
    return out;
  } finally {
    await c.logout();
  }
}

/** Store a message as another mail client would (APPEND), for drafts create_draft can't make. */
async function appendRaw(port, folder, raw, flags = ['\\Draft', '\\Seen']) {
  const c = new ImapFlow({ host: '127.0.0.1', port, secure: false, auth: { user: 'testuser', pass: 'testpass' }, logger: false });
  await c.connect();
  try {
    await c.append(folder, raw, flags);
  } finally {
    await c.logout();
  }
}

/** A raw message without the named header fields (each with its folded lines); the body is left alone. */
function withoutFields(raw, names) {
  const end = raw.indexOf('\r\n\r\n');
  const re = new RegExp(`^(?:${names.join('|')}):.*\\r\\n(?:[ \\t].*\\r\\n)*`, 'gim');
  return raw.slice(0, end + 2).replace(re, '') + raw.slice(end + 2);
}

/** An IMAP command handler that answers NO when `when(data)` holds, for a hoodiecrow plugin. */
const refuse = (command, when = () => true) => (server) => {
  const original = server.getCommandHandler(command);
  server.setCommandHandler(command, (connection, parsed, data, callback) => {
    if (when(data)) {
      connection.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'No' }] }, command, parsed, data);
      return callback();
    }
    return original(connection, parsed, data, callback);
  });
};

function envFor(imapPort, extra = {}) {
  return {
    IMAP_HOST: '127.0.0.1',
    IMAP_PORT: String(imapPort),
    IMAP_TLS: 'false',
    IMAP_USER: 'testuser',
    IMAP_PASSWORD: 'testpass',
    // The mock servers run without TLS, so both are off here. The 'STARTTLS required' tests start from
    // tlsEnv(envFor(...)), which drops them, and name any they set.
    IMAP_REQUIRE_TLS: 'false',
    SMTP_REQUIRE_TLS: 'false',
    EMAIL_FROM: 'Me <me@example.com>',
    ...extra,
  };
}

for (const layout of Object.keys(LAYOUTS)) {
  const L = LAYOUTS[layout];

  describe(`${layout} layout`, () => {
    let imap;
    let port;
    let mcp;

    // A fresh mailbox for every test file section; tests below are ordered and share state.
    before(async () => {
      imap = await startImap(layout);
      port = imap.address().port;
      mcp = await connectMcp(envFor(port));
    });
    after(async () => {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    });

    it('hides send_email and permanent delete by default', async () => {
      const { tools } = await mcp.listTools();
      const names = tools.map((t) => t.name);
      assert.ok(!names.includes('send_email'));
      assert.ok(names.includes('create_draft'));
      const del = tools.find((t) => t.name === 'delete_email');
      assert.equal(del.inputSchema.properties.permanent, undefined);
      const res = await call(mcp, 'send_email', { to: 'x@example.com', subject: 's', body: 'b' });
      assert.match(res.error, /Sending is disabled/);
      assert.ok(!names.includes('send_draft'));
      assert.match((await call(mcp, 'send_draft', { uid: 1 })).error, /Sending is disabled.*Send the draft from your mail client/);
    });

    it('lists folders with their real paths and special use', async () => {
      const folders = await call(mcp, 'list_folders');
      const paths = folders.map((f) => f.path);
      for (const p of [L.drafts, L.sent, L.trash]) assert.ok(paths.includes(p), `${p} in ${paths}`);
      assert.equal(folders.find((f) => f.path === L.sent).special_use, '\\Sent');
    });

    it('list_emails returns only the newest N, newest first', async () => {
      const res = await call(mcp, 'list_emails', { limit: 5 });
      assert.deepEqual(
        res.messages.map((m) => m.subject),
        ['pending purge', 'Message 30', 'Message 29', 'Message 28', 'Message 27']
      );
      assert.equal(res.total_matches, 31);
    });

    it('list_emails combines unseen_only and since_date', async () => {
      const res = await call(mcp, 'list_emails', { unseen_only: true, since_date: '2026-01-21' });
      const subjects = res.messages.map((m) => m.subject).filter((s) => s.startsWith('Message'));
      assert.deepEqual(subjects, ['Message 29', 'Message 27', 'Message 25', 'Message 23', 'Message 21']);
    });

    it('unseen_only must be true or false: the text "false" is refused, not read as true', async () => {
      for (const tool of ['list_emails', 'search_emails']) {
        const res = await call(mcp, tool, { unseen_only: 'false' });
        assert.equal(res.error, 'Error: unseen_only must be true or false', tool);
        const all = await call(mcp, tool, { unseen_only: false, limit: 100 });
        assert.ok(all.messages.some((m) => m.seen === true), `${tool}: unseen_only: false lists read mail too`);
        const unread = await call(mcp, tool, { unseen_only: true, limit: 100 });
        assert.ok(unread.messages.length && unread.messages.every((m) => m.seen === false), `${tool}: unseen_only: true lists only unread mail`);
      }
    });

    it('list_emails takes before_date too', async () => {
      const res = await call(mcp, 'list_emails', { since_date: '2026-01-10', before_date: '2026-01-13' });
      assert.deepEqual(res.messages.map((m) => m.subject), ['Message 12', 'Message 11', 'Message 10']);
    });

    it('an unparsable Date header does not break listing or reading', async () => {
      const res = await call(mcp, 'list_emails', { folder: L.odd });
      assert.ok(!res.error, res.error);
      assert.equal(res.messages.find((m) => m.subject === 'bad date').date, 'soon');
      assert.ok(!(await call(mcp, 'get_email', { folder: L.odd, uid: 1 })).error);
    });

    it('rejects UID ranges, wildcards and junk', async () => {
      for (const uid of ['1:*', '1,2', '*', 0, -1, 1.5, 'abc']) {
        const res = await call(mcp, 'delete_email', { uid });
        assert.ok(res.error, `uid ${JSON.stringify(uid)} should be rejected`);
        assert.match(res.error, /single positive integer/);
      }
      assert.equal((await inspect(port, 'INBOX')).length, 31, 'nothing was deleted');
    });

    it('get_email truncates text, omits HTML unless asked, and does not mark as read', async () => {
      const long = await call(mcp, 'get_email', { uid: 3 + 1, max_chars: 200 });
      assert.equal(long.text.length, 200);
      assert.equal(long.text_truncated, true);
      const html = await call(mcp, 'get_email', { uid: 5 });
      assert.equal(html.html, undefined);
      assert.equal(html.has_html, true);
      assert.match(html.text, /Hello/);
      const withHtml = await call(mcp, 'get_email', { uid: 5, include_html: true });
      assert.match(withHtml.html, /<b>world<\/b>/);
      const flags = (await inspect(port, 'INBOX')).find((m) => m.uid === 5).flags;
      assert.ok(!flags.includes('\\Seen'), 'reading must not set \\Seen');
      assert.match((await call(mcp, 'get_email', { uid: 999 })).error, /No message with UID 999/);
    });

    it('get_email validates max_chars, caps it, and pages long bodies with offset', async () => {
      for (const max_chars of ['abc', 1.5, 50, -1]) {
        assert.match((await call(mcp, 'get_email', { uid: 4, max_chars })).error, /max_chars must be a whole number/);
      }
      assert.match((await call(mcp, 'get_email', { uid: 4, offset: -1 })).error, /offset must be a whole number/);
      const first = await call(mcp, 'get_email', { uid: 4, max_chars: 200 });
      assert.equal(first.text_next_offset, 200);
      const second = await call(mcp, 'get_email', { uid: 4, max_chars: 200, offset: first.text_next_offset });
      assert.equal(second.text_offset, 200);
      assert.equal(first.text + second.text, (await call(mcp, 'get_email', { uid: 4, max_chars: 400 })).text);
      for (const max_chars of [100001, 1000000000]) {
        const over = await call(mcp, 'get_email', { folder: L.odd, uid: 3, max_chars });
        assert.match(over.error, /max_chars must be a whole number from 100 to 100000/, 'refused, as the schema says');
      }
      const huge = await call(mcp, 'get_email', { folder: L.odd, uid: 3, max_chars: 100000 });
      assert.equal(huge.text.length, 100000, 'the ceiling itself is allowed');
      assert.equal(huge.text_total_chars, 120000);
      const tail = await call(mcp, 'get_email', { folder: L.odd, uid: 3, max_chars: 100000, offset: huge.text_next_offset });
      assert.equal(tail.text.length, 20000);
      assert.equal(tail.text_truncated, undefined, 'last window is not truncated');
      const past = await call(mcp, 'get_email', { uid: 4, offset: 900000 });
      assert.equal(past.text, '');
      assert.equal(past.text_past_end, true, 'an offset past the end is marked, not an empty email');
      assert.equal(tail.text_past_end, undefined);
      for (const offset of [1e21, 2e9]) {
        assert.match((await call(mcp, 'get_email', { uid: 4, offset })).error, /offset must be a whole number from 0 to 1000000000/);
      }
    });

    it('get_email pages the HTML separately with html_offset', async () => {
      const first = await call(mcp, 'get_email', { uid: 5, include_html: true, max_chars: 100 });
      assert.equal(first.html_next_offset, 100);
      const next = await call(mcp, 'get_email', { uid: 5, include_html: true, max_chars: 100, html_offset: 100 });
      assert.equal(next.html_offset, 100);
      assert.equal(next.text_offset, undefined, 'the text window stays at its own offset');
      assert.equal(first.html + next.html, (await call(mcp, 'get_email', { uid: 5, include_html: true, max_chars: 200 })).html);
    });

    it('search_emails matches subject and sender', async () => {
      const res = await call(mcp, 'search_emails', { subject: 'Message 1', from: 'sender12' });
      assert.deepEqual(res.messages.map((m) => m.uid), [12]);
    });

    it('search_emails refuses a criterion that is not text instead of listing everything', async () => {
      for (const [key, value, kind] of [
        ['subject', { path: '/etc/passwd' }, 'an object'],
        ['from', 12, 'a number'],
        ['to', ['a'], 'an array'],
        ['body', false, 'a boolean'],
      ]) {
        const res = await call(mcp, 'search_emails', { [key]: value });
        assert.match(res.error ?? '', new RegExp(`${key} must be text, not ${kind}`), `search_emails refuses ${key}`);
      }
      const blank = await call(mcp, 'search_emails', { subject: '  ', from: 'sender12' });
      assert.deepEqual(blank.messages.map((m) => m.uid), [12], 'a blank criterion is still ignored');
    });

    it('create_draft saves to the real Drafts folder and blocks header injection', async () => {
      const res = await call(mcp, 'create_draft', {
        to: 'friend@example.com',
        subject: 'Café ünïcode\r\nBcc: evil@attacker.example',
        body: 'Draft body',
        bcc: 'boss@example.com',
      });
      assert.equal(res.folder, L.drafts);
      const drafts = await inspect(port, L.drafts);
      const d = drafts.find((m) => m.parsed.subject?.startsWith('Café'));
      assert.ok(d, 'draft saved');
      assert.equal(d.parsed.subject, 'Café ünïcode Bcc: evil@attacker.example');
      assert.equal(d.parsed.bcc.text, 'boss@example.com', 'only the real Bcc');
      assert.ok(!/^Bcc: evil/im.test(d.raw), 'no injected header');
      assert.match(d.raw, /^Subject: =\?UTF-8\?/m, 'non-ASCII subject is encoded');
      assert.ok(d.flags.includes('\\Draft'));
    });

    it('refuses a non-text body or html, so no local file or URL can be read into a message', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'imap-mcp-secret-'));
      const secretFile = join(dir, 'secret.txt');
      const secret = `SECRET-${Math.random().toString(36).slice(2)}`;
      writeFileSync(secretFile, secret);
      const smtp = await startSmtp();
      const client = await connectMcp(
        envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' })
      );
      try {
        const fileArg = { path: secretFile };
        const draft = await call(client, 'create_draft', { to: 'x@example.com', subject: 'leak', body: fileArg });
        assert.match(draft.error, /body must be text, not an object/);
        const viaHtml = await call(client, 'create_draft', { to: 'x@example.com', subject: 'leak', html: { href: 'http://127.0.0.1:9/' } });
        assert.match(viaHtml.error, /html must be text, not an object/);
        const sent = await call(client, 'send_email', { to: 'x@example.com', subject: 'leak', body: fileArg });
        assert.match(sent.error, /body must be text, not an object/);
        const sentHtml = await call(client, 'send_email', { to: 'x@example.com', subject: 'leak', html: fileArg });
        assert.match(sentHtml.error, /html must be text, not an object/);
        const sentCc = await call(client, 'send_email', { to: 'x@example.com', cc: ['y@example.com'], subject: 'leak', body: 'b' });
        assert.match(sentCc.error, /cc must be text, not an array/);
        const sentReply = await call(client, 'send_email', { reply_to_uid: 3, body: fileArg });
        assert.match(sentReply.error, /body must be text, not an object/);
        assert.equal(smtp.received.length, 0, 'nothing reached the SMTP server');
        for (const [key, value, kind] of [
          ['to', { address: 'x@example.com' }, 'an object'],
          ['cc', 7, 'a number'],
          ['bcc', true, 'a boolean'],
          ['subject', fileArg, 'an object'],
          ['body', 42, 'a number'],
        ]) {
          const res = await call(client, 'create_draft', { to: 'x@example.com', subject: 's', body: 'b', [key]: value });
          assert.match(res.error ?? '', new RegExp(`${key} must be text, not ${kind}`), `create_draft refuses ${key}`);
        }
        const reply = await call(client, 'create_draft', { reply_to_uid: 3, html: fileArg });
        assert.match(reply.error, /html must be text, not an object/);
        await call(client, 'create_draft', { to: 'x@example.com', subject: 'to update', body: 'plain' });
        const uid = (await call(client, 'list_drafts')).messages.find((m) => m.subject === 'to update').uid;
        for (const key of ['html', 'body', 'subject', 'to', 'cc', 'bcc']) {
          const updated = await call(client, 'update_draft', { uid, [key]: fileArg });
          assert.match(updated.error ?? '', new RegExp(`${key} must be text, not an object`), `update_draft refuses ${key}`);
        }
        const drafts = await inspect(port, L.drafts);
        assert.ok(!drafts.some((m) => m.raw.includes(secret)), 'the secret never reached Drafts');
        const kept = drafts.filter((m) => m.parsed.subject === 'to update');
        assert.equal(kept.length, 1, 'the refused updates left one draft');
        assert.equal(kept[0].parsed.text.trim(), 'plain', 'the refused updates left the draft as it was');
      } finally {
        await client.close();
        await new Promise((resolve) => smtp.server.close(resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('create_draft as a reply threads correctly', async () => {
      const res = await call(mcp, 'create_draft', { reply_to_uid: 3, body: 'Thanks!' });
      assert.equal(res.subject, 'Re: Message 3');
      assert.equal(res.to, 'Replies <replies@example.com>');
      const d = (await inspect(port, L.drafts)).find((m) => m.parsed.subject === 'Re: Message 3');
      assert.equal(d.parsed.inReplyTo, '<msg3@example.com>');
      assert.deepEqual(d.parsed.references, ['<root@example.com>', '<parent@example.com>', '<msg3@example.com>']);
    });

    it('a reply goes to the real address, whatever the display name says', async () => {
      const res = await call(mcp, 'create_draft', { reply_to_uid: 2, reply_to_folder: L.odd, body: 'hi' });
      assert.ok(!res.error, res.error);
      const d = (await inspect(port, L.drafts)).find((m) => m.parsed.subject === 'Re: tricky name');
      assert.deepEqual(d.parsed.to.value.map((a) => a.address), ['a@original.example']);
    });

    describe('replies: reply_all and the quoted original', () => {
      let client;
      before(async () => {
        client = await connectMcp(envFor(port, { SMTP_USER: 'alias@example.com' }));
      });
      after(async () => {
        await client.close();
      });
      const reply = (uid, args) => call(client, 'create_draft', { reply_to_uid: uid, reply_to_folder: L.odd, ...args });
      const saved = async (subject) => (await inspect(port, L.drafts)).find((m) => m.parsed.subject === `Re: ${subject}`);
      const addresses = (field) => (field ? field.value.map((a) => a.address.toLowerCase()) : []);

      it('reply_all: To is Reply-To plus the original To, Cc the original Cc, without your own addresses or repeats', async () => {
        const res = await reply(4, { reply_all: true, subject: 'all', body: 'Thanks' });
        assert.ok(!res.error, res.error);
        const d = await saved('all');
        assert.deepEqual(addresses(d.parsed.to), ['sam.reply@example.com', 'alice@example.com']);
        assert.deepEqual(addresses(d.parsed.cc), ['bob@example.com', 'carol@example.com'], 'alias (SMTP_USER) and the repeated alice are gone');
        assert.equal(d.parsed.to.value[0].name, 'Sam Lists');
        assert.equal(res.to, 'Sam Lists <sam.reply@example.com>, Alice <alice@example.com>');
        assert.equal(res.cc, 'Bob <bob@example.com>, Carol <carol@example.com>');

        await reply(4, { subject: 'one', body: 'Thanks' });
        const one = await saved('one');
        assert.deepEqual(addresses(one.parsed.to), ['sam.reply@example.com'], 'without reply_all: Reply-To only');
        assert.equal(one.parsed.cc, undefined);

        await reply(6, { reply_all: true, subject: 'fallback' });
        const fallback = await saved('fallback');
        assert.deepEqual(addresses(fallback.parsed.to), ['dave@example.com'], 'an empty To takes the first Cc');
        assert.deepEqual(addresses(fallback.parsed.cc), ['erin@example.com']);

        for (const [args, fields] of [[{ reply_all: true }, 'Reply-To/From, To and Cc'], [{}, 'Reply-To/From']]) {
          assert.equal(
            (await reply(7, { ...args, subject: 'nobody' })).error,
            `Error: No one to reply to: every address in the original's ${fields} is your own (EMAIL_FROM, SMTP_USER or IMAP_USER). Give to.`
          );
        }
        assert.equal(
          (await reply(3, { reply_all: true, subject: 'nobody' })).error,
          'Error: No one to reply to: the original has no address in its Reply-To/From, To and Cc. Give to.',
          'with reply_all the message names the fields it read'
        );
        assert.equal(await saved('nobody'), undefined, 'nothing saved');
      });

      it('an explicit to or cc replaces the computed field', async () => {
        await reply(4, { reply_all: true, subject: 'cc given', cc: 'Zed <zed@example.com>' });
        const ccGiven = await saved('cc given');
        assert.deepEqual(addresses(ccGiven.parsed.to), ['sam.reply@example.com', 'alice@example.com']);
        assert.deepEqual(addresses(ccGiven.parsed.cc), ['zed@example.com']);
        await reply(4, { reply_all: true, subject: 'to given', to: 'bob@example.com' });
        const toGiven = await saved('to given');
        assert.deepEqual(addresses(toGiven.parsed.to), ['bob@example.com']);
        assert.deepEqual(addresses(toGiven.parsed.cc), ['alice@example.com', 'carol@example.com'], 'computed Cc without the given To');
      });

      it('quotes the original below the body: attribution, "> " on every line, a cap, and no quote when asked', async () => {
        await reply(4, { subject: 'quoted', body: 'Thanks\n' });
        const quoted = await saved('quoted');
        assert.equal(
          quoted.parsed.text.replace(/\n$/, ''),
          'Thanks\n\nOn Tue, 02 Jun 2026 09:30:00 +0000, Sam wrote:\n> Line one\n> \n> Line three'
        );
        assert.equal(quoted.parsed.html, false, 'no HTML part unless the reply has html');

        await reply(1, { subject: 'undated', body: 'ok' });
        const undated = await saved('undated');
        assert.equal(undated.parsed.text.replace(/\n$/, ''), 'ok\n\na@example.com wrote:\n> x', 'an unparsable Date: no "On <date>,"');

        await reply(8, { subject: 'long', body: 'ok' });
        const lines = (await saved('long')).parsed.text.replace(/\n$/, '').split('\n');
        assert.equal(lines[2], 'long@example.com wrote:');
        const quotedLines = lines.slice(3);
        assert.ok(quotedLines.every((l) => l.startsWith('> ')), 'every quoted line starts with "> "');
        assert.equal(quotedLines.at(-1), '> [quoted text truncated]');
        assert.equal(quotedLines.slice(0, -1).map((l) => l.slice(2)).join('\n').length, 50000, 'the original is cut at 50,000 characters');

        await reply(10, { subject: 'astral', body: 'ok' });
        const astral = (await saved('astral')).parsed.text.replace(/\n$/, '').split('\n');
        assert.deepEqual(astral.slice(3), [`> ${'\u{1F600}'.repeat(50000)}`, '> [quoted text truncated]'], 'the cap counts code points and splits none');

        assert.match((await reply(3, { subject: 'no sender' })).error, /No one to reply to: the original has no address in its Reply-To\/From\. Give to\./);
        await reply(3, { subject: 'no sender', to: 'x@example.com', body: 'ok' });
        assert.equal((await saved('no sender')).parsed.text.split('\n')[2], 'the sender wrote:', 'an original without From');

        await reply(4, { subject: 'unquoted', body: 'Just this', quote_original: false });
        assert.equal((await saved('unquoted')).parsed.text.trim(), 'Just this');

        assert.match((await reply(4, { subject: 'bad', reply_all: 'yes' })).error, /reply_all must be true or false/);
        const sender = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', SMTP_SECURE: 'false' }));
        try {
          for (const [c, tool] of [[client, 'create_draft'], [sender, 'send_email']]) {
            for (const key of ['reply_all', 'quote_original']) {
              const res = await call(c, tool, { to: 'a@example.com', subject: 'not a reply', [key]: false });
              assert.equal(res.error, `Error: ${key} is used only with reply_to_uid`, tool);
            }
          }
        } finally {
          await sender.close();
        }
      });

      it("the HTML quote is the original's text, escaped; the original's HTML is never copied", async () => {
        await reply(5, { subject: 'html quote', body: 'Plain', html: '<p>Mine</p>' });
        const d = await saved('html quote');
        assert.ok(d.parsed.html.startsWith('<p>Mine</p><p>On Tue, 02 Jun 2026 09:30:00 +0000, Sam wrote:</p><blockquote>'), d.parsed.html);
        assert.match(d.parsed.html, /<blockquote>Watch &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;this&quot;<\/blockquote>/);
        assert.doesNotMatch(d.parsed.html, /<script|ORIGINAL-HTML-MARKER|tracker\.example/);
        assert.match(d.parsed.text, /^> Watch <script>alert\(1\)<\/script> & "this"$/m, 'the text quote is the text as written');
        await reply(4, { subject: 'html lines', body: 'b', html: '<p>h</p>' });
        assert.match((await saved('html lines')).parsed.html, /<blockquote>Line one<br><br>Line three<\/blockquote>$/);
      });

      it('with reply_all a display name holding "," and "<" never becomes a recipient', async () => {
        await reply(9, { reply_all: true, subject: 'tricky all' });
        const d = await saved('tricky all');
        assert.deepEqual(addresses(d.parsed.to), ['a@original.example', 'to@original.example']);
        assert.deepEqual(addresses(d.parsed.cc), ['cc@original.example']);
        await reply(2, { reply_all: true, subject: 'tricky name' });
        assert.deepEqual(addresses((await saved('tricky name')).parsed.to), ['a@original.example']);
      });

      it('send_email with reply_all sends to To and Cc and quotes the original', async () => {
        const smtp = await startSmtp();
        const sender = await connectMcp(
          envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', SMTP_USER: 'alias@example.com' })
        );
        try {
          const res = await call(sender, 'send_email', { reply_to_uid: 4, reply_to_folder: L.odd, reply_all: true, body: 'Sent' });
          assert.ok(res.sent, res.error);
          const wire = smtp.received.at(-1);
          assert.deepEqual(
            wire.envelope.rcptTo.map((r) => r.address.toLowerCase()).sort(),
            ['alice@example.com', 'bob@example.com', 'carol@example.com', 'sam.reply@example.com']
          );
          const quote = /^Sent\n\nOn Tue, 02 Jun 2026 09:30:00 \+0000, Sam wrote:\n> Line one$/m;
          assert.match((await simpleParser(wire.raw)).text, quote);
          assert.equal(res.sent_copy, `saved to "${L.sent}"`);
          const copy = (await inspect(port, L.sent)).find((m) => m.parsed.messageId === res.message_id);
          assert.ok(copy, 'a Sent copy with the same Message-ID');
          assert.match(copy.parsed.text, quote, 'the Sent copy carries the quote');
        } finally {
          await sender.close();
          await new Promise((resolve) => smtp.server.close(resolve));
        }
      });
    });

    it('get_draft returns the HTML body', async () => {
      await call(mcp, 'create_draft', { to: 'h@example.com', subject: 'html draft', body: 'plain', html: '<p>rich</p>' });
      const listed = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'html draft');
      const draft = await call(mcp, 'get_draft', { uid: listed.uid });
      assert.match(draft.html, /<p>rich<\/p>/);
      assert.equal(draft.text.trim(), 'plain');
    });

    it('update_draft keeps unchanged fields and saves before removing the old draft', async () => {
      const before = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'Re: Message 3');
      const res = await call(mcp, 'update_draft', { uid: before.uid, body: 'Thanks again!' });
      assert.equal(res.updated, true);
      const drafts = await inspect(port, L.drafts);
      const fresh = drafts.find((m) => m.uid === res.new_uid);
      assert.equal(fresh.parsed.subject, 'Re: Message 3');
      assert.deepEqual(fresh.parsed.to.value, [{ name: 'Replies', address: 'replies@example.com' }]);
      assert.equal(fresh.parsed.text.trim(), 'Thanks again!');
      assert.equal(fresh.parsed.inReplyTo, '<msg3@example.com>', 'threading kept');
      const old = drafts.find((m) => m.uid === before.uid);
      if (layout === 'gmail') {
        assert.equal(old, undefined, 'old draft removed with UID EXPUNGE');
      } else {
        assert.ok(old.flags.includes('\\Deleted'), 'old draft only flagged without UIDPLUS');
        assert.match(res.old_draft, /flagged/);
        assert.ok(drafts.some((m) => m.parsed.subject === 'other draft'), 'unrelated \\Deleted draft untouched');
      }
      assert.match((await call(mcp, 'update_draft', { uid: 999, body: 'x' })).error, /No draft with UID 999/);
    });

    it('mark_email sets and clears flags', async () => {
      const res = await call(mcp, 'mark_email', { uid: 7, seen: true, flagged: true });
      assert.ok(res.flags.includes('\\Seen') && res.flags.includes('\\Flagged'));
      const res2 = await call(mcp, 'mark_email', { uid: 7, seen: false });
      assert.ok(!res2.flags.includes('\\Seen') && res2.flags.includes('\\Flagged'));
    });

    if (layout === 'gmail') {
      it('move_email and delete_email move one message without purging others', async () => {
        const moved = await call(mcp, 'move_email', { uid: 9, target_folder: 'Archive' });
        assert.equal(moved.moved, true);
        assert.equal(moved.partial, undefined);
        assert.equal(moved.source_message, 'removed');
        const archived = (await inspect(port, L.archive)).find((m) => m.uid === moved.new_uid);
        assert.equal(archived?.parsed.subject, 'Message 9', 'new_uid is the message in the target folder');
        const del = await call(mcp, 'delete_email', { uid: 11 });
        assert.equal(del.moved_to, L.trash);
        const inbox = await inspect(port, 'INBOX');
        assert.ok(!inbox.some((m) => m.uid === 9 || m.uid === 11));
        assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'other \\Deleted message survives');
        assert.ok((await inspect(port, L.trash)).some((m) => m.parsed.subject === 'Message 11'));
        const again = await call(mcp, 'delete_email', { uid: del.new_uid, folder: L.trash });
        assert.match(again.error, /already in Trash/);
        assert.match((await call(mcp, 'delete_email', { uid: 13, permanent: true })).error, /disabled/);
      });

      it('permanent delete, when enabled, removes only that message', async () => {
        const client = await connectMcp(envFor(port, { ALLOW_PERMANENT_DELETE: 'true' }));
        const res = await call(client, 'delete_email', { uid: 13, permanent: true });
        assert.equal(res.permanent, true);
        assert.equal(res.deleted, true);
        const inbox = await inspect(port, 'INBOX');
        assert.ok(!inbox.some((m) => m.uid === 13));
        assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'other \\Deleted message survives');
        await client.close();
      });
    } else {
      it('without MOVE/UIDPLUS, move and delete copy and only flag the original (no purge)', async () => {
        const moved = await call(mcp, 'move_email', { uid: 9, target_folder: L.archive });
        assert.equal(moved.moved, true, 'flagged \\Deleted is a completed move on these servers');
        assert.equal(moved.partial, undefined);
        assert.match(moved.source_message, /flagged \\Deleted/);
        const del = await call(mcp, 'delete_email', { uid: 11 });
        assert.equal(del.moved_to, L.trash);
        assert.match(del.source_message, /flagged \\Deleted/);
        assert.equal(del.deleted, true);
        assert.equal(del.partial, undefined);
        const inbox = await inspect(port, 'INBOX');
        assert.equal(inbox.length, 31, 'nothing purged');
        for (const uid of [9, 11]) assert.ok(inbox.find((m) => m.uid === uid).flags.includes('\\Deleted'));
        assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'other \\Deleted message untouched');
        assert.equal(moved.new_uid, null, 'without UIDPLUS the server reports no COPYUID');
        assert.ok((await inspect(port, L.archive)).some((m) => m.parsed.subject === 'Message 9'));
        assert.ok((await inspect(port, L.trash)).some((m) => m.parsed.subject === 'Message 11'));
        const client = await connectMcp(envFor(port, { ALLOW_PERMANENT_DELETE: 'true' }));
        assert.match((await call(client, 'delete_email', { uid: 13, permanent: true })).error, /lacks UIDPLUS/);
        await client.close();
        assert.equal((await inspect(port, 'INBOX')).length, 31);
      });
    }

    it('send_email (when enabled) sends, threads, and files a copy in Sent', async () => {
      const smtp = await startSmtp();
      const client = await connectMcp(
        envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' })
      );
      const res = await call(client, 'send_email', {
        reply_to_uid: 3,
        body: 'Sent reply',
        bcc: 'hidden@example.com',
      });
      assert.equal(res.sent, true);
      assert.equal(res.sent_copy, `saved to "${L.sent}"`);
      assert.equal(smtp.received.length, 1);
      const wire = smtp.received[0];
      assert.deepEqual(
        wire.envelope.rcptTo.map((r) => r.address).sort(),
        ['hidden@example.com', 'replies@example.com']
      );
      assert.ok(!/^Bcc:/im.test(wire.raw), 'Bcc header not sent over the wire');
      const onWire = await simpleParser(wire.raw);
      assert.equal(onWire.inReplyTo, '<msg3@example.com>');
      const copy = (await inspect(port, L.sent)).find((m) => m.parsed.messageId === res.message_id);
      assert.ok(copy, 'copy in Sent with the same Message-ID');
      assert.equal(copy.parsed.bcc.text, 'hidden@example.com', 'Sent copy keeps Bcc for the record');
      assert.ok(copy.flags.includes('\\Seen'));
      const tricky = await call(client, 'send_email', { reply_to_uid: 2, reply_to_folder: L.odd, body: 'hi' });
      assert.ok(tricky.sent, tricky.error);
      assert.deepEqual(smtp.received[1].envelope.rcptTo.map((r) => r.address), ['a@original.example']);
      await client.close();
      await new Promise((resolve) => smtp.server.close(resolve));
    });

    describe('send_draft', () => {
      let smtp;
      let client;
      const draftUid = async (subject) => (await call(client, 'list_drafts', { limit: 100 })).messages.find((m) => m.subject === subject)?.uid;
      before(async () => {
        smtp = await startSmtp();
        client = await connectMcp(
          envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' })
        );
      });
      after(async () => {
        await client.close();
        await new Promise((resolve) => smtp.server.close(resolve));
      });

      it('sends the stored draft unchanged but for Date and Bcc, files it in Sent and removes the draft', async () => {
        await call(client, 'create_draft', {
          reply_to_uid: 3,
          subject: 'send me',
          body: 'Plain words',
          html: '<p>Rich <b>words</b></p>',
          cc: 'Copy <copy@example.com>',
          bcc: 'hidden@example.com',
        });
        const uid = await draftUid('Re: send me');
        const stored = (await inspect(port, L.drafts)).find((m) => m.uid === uid);
        const before = smtp.received.length;
        const res = await call(client, 'send_draft', { uid });
        assert.ok(!res.error, res.error);
        assert.equal(res.sent, true);
        assert.equal(res.partial, undefined);
        assert.equal(res.message_id, stored.parsed.messageId);
        assert.equal(res.sent_copy, `saved to "${L.sent}"`);
        assert.deepEqual(res.accepted.sort(), ['copy@example.com', 'hidden@example.com', 'replies@example.com'], 'accepted: the envelope addresses');
        assert.deepEqual(res.rejected, []);
        assert.equal(smtp.received.length, before + 1);
        const wire = smtp.received.at(-1);
        assert.equal(wire.envelope.mailFrom.address, 'me@example.com', 'envelope sender is the address of EMAIL_FROM');
        assert.deepEqual(
          wire.envelope.rcptTo.map((r) => r.address).sort(),
          ['copy@example.com', 'hidden@example.com', 'replies@example.com']
        );
        const header = wire.raw.slice(0, wire.raw.indexOf('\r\n\r\n'));
        assert.doesNotMatch(header, /^Bcc:/im, 'no Bcc header on the wire');
        assert.doesNotMatch(wire.raw, /hidden@example\.com/, 'the Bcc address is nowhere in the message');
        assert.equal(withoutFields(wire.raw, ['Date']), withoutFields(stored.raw, ['Date', 'Bcc']), 'byte-for-byte but for Date and Bcc');
        const onWire = await simpleParser(wire.raw);
        assert.equal(onWire.messageId, stored.parsed.messageId);
        assert.equal(onWire.inReplyTo, '<msg3@example.com>');
        assert.equal(onWire.subject, 'Re: send me');
        assert.equal(onWire.html, stored.parsed.html);
        assert.equal(onWire.text, stored.parsed.text);
        assert.equal((header.match(/^Date:/gim) || []).length, 1, 'one Date header');

        const copy = (await inspect(port, L.sent)).find((m) => m.parsed.messageId === res.message_id);
        assert.ok(copy, 'Sent copy with the same Message-ID');
        assert.equal(copy.parsed.bcc.text, 'hidden@example.com', 'the Sent copy keeps Bcc');
        assert.equal(copy.parsed.date.getTime(), onWire.date.getTime(), 'the Sent copy carries the send Date');
        assert.equal(withoutFields(copy.raw, ['Date']), withoutFields(stored.raw, ['Date']), 'the Sent copy is the draft but for Date');
        assert.ok(copy.flags.includes('\\Seen'));

        const drafts = await inspect(port, L.drafts);
        const left = drafts.find((m) => m.uid === uid);
        if (layout === 'gmail') {
          assert.equal(res.draft, 'removed');
          assert.equal(left, undefined, 'draft removed with UID EXPUNGE');
        } else {
          assert.match(res.draft, /^flagged \\Deleted, not removed/);
          await assertQuotesValue(client, 'send_draft', 'draft', res.draft);
          assert.ok(left.flags.includes('\\Deleted'), 'draft only flagged without UIDPLUS');
          assert.ok(drafts.some((m) => m.parsed.subject === 'other draft'), 'unrelated \\Deleted draft untouched');
        }
        const again = await call(client, 'send_draft', { uid });
        assert.match(again.error, layout === 'gmail' ? /No message with UID/ : /flagged \\Deleted.*not sending it/);
        assert.equal(smtp.received.length, before + 1, 'a retry sends nothing');
      });

      it('removes a folded Bcc whole, sets Date to the send time, and takes recipients from groups, deduped', async () => {
        const raw =
          'From: Me <me@example.com>\r\nTo: a@example.com\r\nCc: Team: c@example.com, A@Example.COM;\r\n' +
          'Bcc: b1@example.com,\r\n b2@example.com\r\nSubject: folded\r\nDate: Mon, 01 Jan 2024 00:00:00 +0000\r\n' +
          'Message-ID: <folded-' + layout + '@example.com>\r\n\r\nbody line\r\n';
        await appendRaw(port, L.drafts, raw);
        const started = Date.now() - 1000;
        const res = await call(client, 'send_draft', { uid: await draftUid('folded') });
        assert.ok(!res.error, res.error);
        const wire = smtp.received.at(-1);
        assert.deepEqual(wire.envelope.rcptTo.map((r) => r.address), ['a@example.com', 'c@example.com', 'b1@example.com', 'b2@example.com']);
        assert.doesNotMatch(wire.raw, /b[12]@example\.com|^Bcc/im, 'both lines of the folded Bcc are gone');
        assert.ok((await simpleParser(wire.raw)).date.getTime() >= started, 'Date is the send time, not the saved one');
        assert.equal(withoutFields(wire.raw, ['Date']), withoutFields(raw, ['Date', 'Bcc']));

        // No Date: one is added first. Two Date fields: they become one.
        for (const [subject, dates] of [['undated', ''], ['twice dated', 'Date: Mon, 01 Jan 2024 00:00:00 +0000\r\n'.repeat(2)]]) {
          const plain = `To: a@example.com\r\nSubject: ${subject}\r\n${dates}\r\nbody\r\n`;
          await appendRaw(port, L.drafts, plain);
          assert.ok(!(await call(client, 'send_draft', { uid: await draftUid(subject) })).error, subject);
          const sent = smtp.received.at(-1).raw;
          assert.equal((sent.match(/^Date:/gim) || []).length, 1, `${subject}: one Date`);
          if (!dates) assert.match(sent, /^Date: /, 'added first');
          assert.equal(withoutFields(sent, ['Date']), withoutFields(plain, ['Date']), subject);
        }
      });

      it('refuses a missing UID, a draft without recipients, a \\Deleted draft and an oversized draft, sending nothing', async () => {
        const before = smtp.received.length;
        assert.match((await call(client, 'send_draft', { uid: 99999 })).error, /No message with UID 99999/);
        assert.match((await call(client, 'send_draft', { uid: '1:*' })).error, /single positive integer/);
        await appendRaw(port, L.drafts, 'From: me@example.com\r\nSubject: nobody\r\nTo: undisclosed-recipients:;\r\n\r\nx\r\n');
        const nobody = await draftUid('nobody');
        assert.match((await call(client, 'send_draft', { uid: nobody })).error, /no recipients/);
        await appendRaw(port, L.drafts, 'To: a@example.com\r\nSubject: binned\r\n\r\nx\r\n', ['\\Draft', '\\Deleted']);
        assert.match((await call(client, 'send_draft', { uid: await draftUid('binned') })).error, /flagged \\Deleted/);
        await appendRaw(port, L.drafts, `To: a@example.com\r\nSubject: huge draft\r\n\r\n${'x'.repeat(25 * 1024 * 1024)}\r\n`);
        assert.match((await call(client, 'send_draft', { uid: await draftUid('huge draft') })).error, /at most 26214400 bytes \(25 MiB\)/);
        assert.equal(smtp.received.length, before, 'nothing sent');
        const kept = (await inspect(port, L.drafts)).find((m) => m.uid === nobody);
        assert.ok(kept && !kept.flags.includes('\\Deleted'), 'a refused draft is untouched');
      });

      it('sends a draft once when two send_draft calls for it run at the same time', async () => {
        await call(client, 'create_draft', { to: 'a@example.com', subject: 'twice at once', body: 'x' });
        const uid = await draftUid('twice at once');
        const before = smtp.received.length;
        const results = await Promise.all([call(client, 'send_draft', { uid }), call(client, 'send_draft', { uid })]);
        assert.equal(smtp.received.length, before + 1, 'one message on the wire');
        assert.equal(results.filter((r) => r.sent === true).length, 1);
        assert.match(results.find((r) => r.error).error, /already being sent by another send_draft call/);
      });

      it('leaves the draft untouched when the SMTP server refuses the message', async () => {
        const refusing = await startSmtp({ rejectData: true });
        const c = await connectMcp(
          envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(refusing.port), SMTP_SECURE: 'false' })
        );
        try {
          await call(c, 'create_draft', { to: 'a@example.com', subject: 'refused send', body: 'x' });
          const uid = await draftUid('refused send');
          const res = await call(c, 'send_draft', { uid });
          assert.match(res.error, /Message refused/);
          const left = (await inspect(port, L.drafts)).find((m) => m.uid === uid);
          assert.ok(left && !left.flags.includes('\\Deleted'), 'still in Drafts, unflagged');
          assert.ok(!(await inspect(port, L.sent)).some((m) => m.parsed.subject === 'refused send'), 'no Sent copy');
        } finally {
          await c.close();
          await new Promise((resolve) => refusing.server.close(resolve));
        }
      });
    });
  });
}

// SIGNATURE_FILE, on a mailbox of its own so its drafts don't crowd the shared one's listings.
for (const layout of Object.keys(LAYOUTS)) {
  const L = LAYOUTS[layout];
  describe(`${layout} layout: signature`, () => {
    describe('signature (SIGNATURE_FILE)', () => {
      let imap;
      let port;
      let dir;
      let sigFile;
      let client;
      // CRLF line breaks and a trailing newline, both normalised away; <b> must come out escaped in HTML.
      const SIG = 'Daryl Q\r\n<b>WebSpider</b> & co\r\n';
      before(async () => {
        imap = await startImap(layout);
        port = imap.address().port;
        dir = mkdtempSync(join(tmpdir(), 'imap-mcp-sig-'));
        sigFile = join(dir, 'signature.txt');
        writeFileSync(sigFile, SIG);
        client = await connectMcp(envFor(port, { SIGNATURE_FILE: sigFile }));
      });
      after(async () => {
        await client.close();
        await new Promise((resolve) => imap.close(resolve));
        rmSync(dir, { recursive: true, force: true });
      });
      // The newest live draft with this subject (without UIDPLUS a replaced draft stays, flagged \\Deleted).
      const draft = async (subject) =>
        (await inspect(port, L.drafts)).filter((m) => m.parsed.subject === subject && !m.flags.includes('\\Deleted')).at(-1);
      const text = (m) => m.parsed.text.replace(/\n$/, '');

      it('create_draft appends it after "-- ": text as written, HTML escaped with <br> line breaks', async () => {
        const res = await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig plain', body: 'Hello\n\n' });
        assert.ok(!res.error, res.error);
        assert.equal(text(await draft('sig plain')), 'Hello\n\n-- \nDaryl Q\n<b>WebSpider</b> & co');
        await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig html', body: 'Hi', html: '<p>Hi</p>' });
        const d = await draft('sig html');
        assert.equal(d.parsed.html, '<p>Hi</p><br><br>-- <br>Daryl Q<br>&lt;b&gt;WebSpider&lt;/b&gt; &amp; co');
        assert.equal(text(d), 'Hi\n\n-- \nDaryl Q\n<b>WebSpider</b> & co');
        await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig only' });
        assert.equal(text(await draft('sig only')), '-- \nDaryl Q\n<b>WebSpider</b> & co', 'no body: the signature alone');
      });

      it('reads the file on every compose, and signature: false leaves it out', async () => {
        writeFileSync(sigFile, 'Edited sig\n');
        await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig edited', body: 'B' });
        assert.equal(text(await draft('sig edited')), 'B\n\n-- \nEdited sig');
        await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig off', body: 'B', html: '<p>B</p>', signature: false });
        const off = await draft('sig off');
        assert.equal(text(off), 'B');
        assert.equal(off.parsed.html, '<p>B</p>');
        assert.match((await call(client, 'create_draft', { to: 'a@example.com', subject: 's', signature: 'no' })).error, /signature must be true or false/);
        assert.match((await call(client, 'update_draft', { uid: off.uid, body: 'C', signature: 'no' })).error, /signature must be true or false/);
        assert.equal(text(await draft('sig off')), 'B', 'the draft is unchanged');
        writeFileSync(sigFile, SIG);
      });

      it('update_draft: a new body gets it once, a body that has it gets no second, a kept body stays as saved', async () => {
        const created = await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig upd', body: 'First', html: '<p>First</p>' });
        assert.ok(!created.error, created.error);
        const saved = await call(client, 'get_draft', { uid: (await draft('sig upd')).uid });
        // The draft's own body, edited: it already holds the signature.
        const edited = saved.text.replace('First', 'Second');
        const u1 = await call(client, 'update_draft', { uid: (await draft('sig upd')).uid, body: edited, html: saved.html.replace('First', 'Second') });
        assert.ok(!u1.error, u1.error);
        let d = await draft('sig upd');
        assert.equal(text(d), 'Second\n\n-- \nDaryl Q\n<b>WebSpider</b> & co', 'one signature, not two');
        assert.equal(d.parsed.html, '<p>Second</p><br><br>-- <br>Daryl Q<br>&lt;b&gt;WebSpider&lt;/b&gt; &amp; co');
        await call(client, 'update_draft', { uid: d.uid, body: 'Third' });
        d = await draft('sig upd');
        assert.equal(text(d), 'Third\n\n-- \nDaryl Q\n<b>WebSpider</b> & co', 'a new body without it gets it');
        assert.equal(d.parsed.html, '<p>Second</p><br><br>-- <br>Daryl Q<br>&lt;b&gt;WebSpider&lt;/b&gt; &amp; co', 'the kept HTML is not signed again');
        await call(client, 'update_draft', { uid: d.uid, subject: 'sig upd 2' });
        assert.equal(text(await draft('sig upd 2')), 'Third\n\n-- \nDaryl Q\n<b>WebSpider</b> & co', 'no new body: kept as stored');
        await call(client, 'update_draft', { uid: (await draft('sig upd 2')).uid, body: 'Fourth', signature: false });
        assert.equal(text(await draft('sig upd 2')), 'Fourth');
        // A line that merely contains the signature's text is not the signature.
        writeFileSync(sigFile, 'Daryl\n');
        await call(client, 'update_draft', { uid: (await draft('sig upd 2')).uid, body: 'Thanks, Daryl' });
        assert.equal(text(await draft('sig upd 2')), 'Thanks, Daryl\n\n-- \nDaryl');
        writeFileSync(sigFile, SIG);
      });

      it('update_draft after SIGNATURE_FILE changed: a body with a signature block keeps it, a kept part is untouched', async () => {
        await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig changed', body: 'One', html: '<p>One</p>' });
        const saved = await call(client, 'get_draft', { uid: (await draft('sig changed')).uid });
        writeFileSync(sigFile, 'Brand New\n');
        try {
          const u = await call(client, 'update_draft', {
            uid: (await draft('sig changed')).uid,
            body: saved.text.replace('One', 'Two'),
            html: saved.html.replace('One', 'Two'),
          });
          assert.ok(!u.error, u.error);
          const d = await draft('sig changed');
          assert.equal(text(d), 'Two\n\n-- \nDaryl Q\n<b>WebSpider</b> & co', 'the old signature stays; no second one');
          assert.equal(d.parsed.html, '<p>Two</p><br><br>-- <br>Daryl Q<br>&lt;b&gt;WebSpider&lt;/b&gt; &amp; co');
          // A new body is signed; the kept HTML (saved unsigned) is left exactly as it was.
          await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig kept', body: 'K', html: '<p>K</p>', signature: false });
          await call(client, 'update_draft', { uid: (await draft('sig kept')).uid, body: 'K2' });
          const k = await draft('sig kept');
          assert.equal(text(k), 'K2\n\n-- \nBrand New');
          assert.equal(k.parsed.html, '<p>K</p>', 'a kept part is never signed');
        } finally {
          writeFileSync(sigFile, SIG);
        }
      });

      it('update_draft (D15): only this server\'s own signature block counts, not a body\'s own "-- " divider', async () => {
        await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig d15', body: 'A', html: '<p>A</p>', signature: false });
        // A new body with its own divider, and HTML with its own <br>-- <br>: neither is a signature, both are signed.
        await call(client, 'update_draft', {
          uid: (await draft('sig d15')).uid,
          body: 'Notes\n-- \nnot a signature',
          html: '<p>Notes</p><br>-- <br>not a signature',
        });
        let d = await draft('sig d15');
        assert.equal(text(d), 'Notes\n-- \nnot a signature\n\n-- \nDaryl Q\n<b>WebSpider</b> & co', 'the text divider is not a signature');
        assert.equal(
          d.parsed.html,
          '<p>Notes</p><br>-- <br>not a signature<br><br>-- <br>Daryl Q<br>&lt;b&gt;WebSpider&lt;/b&gt; &amp; co',
          'the HTML divider is not a signature'
        );
        // The signature's lines without the "-- " line are not the block either.
        await call(client, 'update_draft', { uid: d.uid, body: 'B\n\nDaryl Q\n<b>WebSpider</b> & co', html: '<p>B</p>' });
        d = await draft('sig d15');
        assert.equal(text(d), 'B\n\nDaryl Q\n<b>WebSpider</b> & co\n\n-- \nDaryl Q\n<b>WebSpider</b> & co');
        // The block with the current signature counts (CRLF too), and so does the stored draft's own block after the
        // file changed, also in a reply, where the block runs on through the quote.
        await call(client, 'update_draft', { uid: d.uid, body: 'C\r\n\r\n-- \r\nDaryl Q\r\n<b>WebSpider</b> & co\r\n', html: '<p>C</p>' });
        d = await draft('sig d15');
        assert.equal(text(d), 'C\n\n-- \nDaryl Q\n<b>WebSpider</b> & co', 'the current block counts with CRLF');
        await call(client, 'create_draft', { reply_to_uid: 4, reply_to_folder: L.odd, subject: 'sig d15 reply', body: 'R', html: '<p>R</p>' });
        const saved = await call(client, 'get_draft', { uid: (await draft('Re: sig d15 reply')).uid });
        writeFileSync(sigFile, 'Brand New\n');
        try {
          await call(client, 'update_draft', {
            uid: (await draft('Re: sig d15 reply')).uid,
            body: saved.text.replace('R', 'R2'),
            html: saved.html.replace('<p>R</p>', '<p>R2</p>'),
          });
          const r = await draft('Re: sig d15 reply');
          assert.equal((text(r).match(/^-- $/gm) || []).length, 1, 'the reply keeps its one signature');
          assert.ok(text(r).startsWith('R2\n\n-- \nDaryl Q\n'), text(r));
          assert.ok(!text(r).includes('Brand New') && !r.parsed.html.includes('Brand New'), 'no second signature in a reply');
          // The same edited body with the stored block cut short is a new body: it is signed.
          await call(client, 'update_draft', { uid: r.uid, body: 'R3\n\n-- \nDaryl Q' });
          assert.equal(text(await draft('Re: sig d15 reply')), 'R3\n\n-- \nDaryl Q\n\n-- \nBrand New');
        } finally {
          writeFileSync(sigFile, SIG);
        }
      });

      it('a reply is body, signature, then the quote', async () => {
        await call(client, 'create_draft', { reply_to_uid: 4, reply_to_folder: L.odd, subject: 'sig reply', body: 'Thanks', html: '<p>Thanks</p>' });
        const d = await draft('Re: sig reply');
        assert.equal(
          text(d),
          'Thanks\n\n-- \nDaryl Q\n<b>WebSpider</b> & co\n\nOn Tue, 02 Jun 2026 09:30:00 +0000, Sam wrote:\n> Line one\n> \n> Line three'
        );
        assert.ok(
          d.parsed.html.startsWith('<p>Thanks</p><br><br>-- <br>Daryl Q<br>&lt;b&gt;WebSpider&lt;/b&gt; &amp; co<p>On Tue, 02 Jun 2026'),
          d.parsed.html
        );
      });

      it('a file that is gone makes the compose an error naming SIGNATURE_FILE, not its path (FS6); nothing is saved or sent', async () => {
        rmSync(sigFile);
        try {
          const res = await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig gone', body: 'B' });
          assert.equal(res.error, 'Error: SIGNATURE_FILE does not exist. Nothing was saved or sent; fix the file and try again.');
          assert.ok(!res.error.includes(dir) && !res.error.includes('signature.txt'), 'no path in a tool result');
          assert.equal(await draft('sig gone'), undefined);
          assert.ok(!(await call(client, 'create_draft', { to: 'a@example.com', subject: 'sig gone', body: 'B', signature: false })).error);
          const kept = await draft('sig gone');
          assert.match((await call(client, 'update_draft', { uid: kept.uid, body: 'C' })).error, /SIGNATURE_FILE does not exist/);
          assert.equal(text(await draft('sig gone')), 'B', 'the draft is unchanged');
          const renamed = await call(client, 'update_draft', { uid: (await draft('sig gone')).uid, subject: 'sig gone 2' });
          assert.ok(!renamed.error, 'without a new body the file is not read');
          assert.equal(text(await draft('sig gone 2')), 'B');
          const smtp = await startSmtp();
          const sender = await connectMcp(
            envFor(port, { SIGNATURE_FILE: sigFile, ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' })
          );
          try {
            assert.match((await call(sender, 'send_email', { to: 'a@example.com', subject: 's', body: 'B' })).error, /SIGNATURE_FILE does not exist/);
            assert.equal(smtp.received.length, 0, 'never sent without the signature');
          } finally {
            await sender.close();
            await new Promise((resolve) => smtp.server.close(resolve));
          }
        } finally {
          writeFileSync(sigFile, SIG);
        }
      });

      it('send_email signs the mail and its Sent copy; send_draft sends the draft as stored, unsigned', async () => {
        const smtp = await startSmtp();
        const sender = await connectMcp(
          envFor(port, { SIGNATURE_FILE: sigFile, ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' })
        );
        try {
          assert.match((await call(sender, 'send_email', { to: 'a@example.com', subject: 's', body: 'B', signature: 'no' })).error, /signature must be true or false/);
          assert.equal(smtp.received.length, 0, 'nothing sent');
          const res = await call(sender, 'send_email', { to: 'a@example.com', subject: 'sig sent', body: 'Sent body' });
          assert.ok(res.sent, res.error);
          const signed = 'Sent body\n\n-- \nDaryl Q\n<b>WebSpider</b> & co';
          assert.equal((await simpleParser(smtp.received.at(-1).raw)).text.replace(/\n$/, ''), signed);
          const copy = (await inspect(port, L.sent)).find((m) => m.parsed.messageId === res.message_id);
          assert.equal(text(copy), signed, 'the Sent copy is signed too');
          await call(sender, 'create_draft', { to: 'a@example.com', subject: 'sig draft', body: 'As stored', signature: false });
          const sent = await call(sender, 'send_draft', { uid: (await draft('sig draft')).uid });
          assert.ok(sent.sent, sent.error);
          assert.equal((await simpleParser(smtp.received.at(-1).raw)).text.replace(/\n$/, ''), 'As stored', 'send_draft adds no signature');
        } finally {
          await sender.close();
          await new Promise((resolve) => smtp.server.close(resolve));
        }
      });
    });
  });
}

// B6: listing and search. Its own mailbox per layout, so the shared fixtures above stay as they are.
const mime = (type, parts) =>
  `MIME-Version: 1.0\r\nContent-Type: multipart/${type}; boundary="BB"\r\n\r\n` + parts.map((p) => `--BB\r\n${p}\r\n`).join('') + '--BB--\r\n';
const LONG_WORDS = 'lorem '.repeat(2000);
/** INBOX for the B6 tests, by UID: the step-0 attachment cases (1-5), then the preview and search cases (6-11). */
function b6Inbox() {
  const day = (d) => new Date(`2026-03-${String(d).padStart(2, '0')}T12:00:00Z`);
  const head = (n, extra = '') => `From: s${n}@example.com\r\nTo: me@example.com\r\nSubject: b6 message ${n}${extra}\r\nMessage-ID: <b6-${n}@example.com>\r\n`;
  const raws = [
    head(1) + mime('mixed', ['Content-Type: text/plain; charset=utf-8\r\n\r\nSee the attached file', 'Content-Type: application/pdf\r\nContent-Disposition: attachment; filename="a.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERg==']),
    head(2) + mime('related', ['Content-Type: text/html; charset=utf-8\r\n\r\n<p>Logo below <img src="cid:img1"></p>', 'Content-Type: image/png\r\nContent-ID: <img1>\r\nContent-Disposition: inline; filename="logo.png"\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K']),
    head(3) + mime('mixed', ['Content-Type: text/plain\r\n\r\nInline photo', 'Content-Type: image/jpeg\r\nContent-Disposition: inline; filename="x.jpg"\r\nContent-Transfer-Encoding: base64\r\n\r\n/9j/']),
    head(4) + mime('mixed', ['Content-Type: text/plain\r\n\r\nThe numbers', 'Content-Type: text/csv\r\n\r\na,b\r\n1,2']),
    head(5) + mime('mixed', ['Content-Type: text/plain\r\n\r\nName only', 'Content-Type: application/pdf; name=x.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERg==']),
    head(6) + 'MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9   =E2=82=AC  soft=\r\nbreak\r\n\r\nnext line\r\n',
    head(7) + `MIME-Version: 1.0\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from('Olé señor, café', 'latin1').toString('base64')}\r\n`,
    head(8) + 'MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><head><title>T</title><style>p { color: red }</style></head><body><!-- hidden --><p>Hello&nbsp;<b>bold</b> &amp; world &#8364;</p><script>steal()</script></body></html>',
    head(9) + `\r\n${LONG_WORDS}quokka\r\n`,
    head(10, ' zebra') + '\r\nneedle in the body\r\n',
    head(11) + mime('alternative', ['Content-Type: text/plain\r\n\r\nPlain part wins', 'Content-Type: text/html\r\n\r\n<p>HTML part</p>']),
  ];
  return {
    messages: raws.map((raw, i) => ({ raw, flags: i + 1 === 10 ? ['\\Flagged'] : [], internaldate: day(i + 1) })),
  };
}
/** Another folder's messages: a needle newer than INBOX's, one with an attachment, and INBOX 11 again (same Message-ID). */
const b6Archive = () => ({
  messages: [
    { raw: 'Subject: archived needle\r\nMessage-ID: <b6-arch@example.com>\r\n\r\nneedle archived', internaldate: new Date('2026-03-20T12:00:00Z') },
    { raw: 'Subject: archived file\r\nMessage-ID: <b6-file@example.com>\r\n' + mime('mixed', ['Content-Type: text/plain\r\n\r\nfile', 'Content-Type: application/zip; name=z.zip\r\n\r\nPK']), internaldate: new Date('2026-02-01T12:00:00Z') },
    { raw: 'Subject: b6 message 11\r\nMessage-ID: <b6-11@example.com>\r\n\r\nPlain part wins', internaldate: new Date('2026-03-11T12:00:00Z') },
  ],
});
const needle = (where) => ({ messages: [{ raw: `Subject: ${where} needle\r\nMessage-ID: <b6-${where}@example.com>\r\n\r\nneedle in ${where}`, internaldate: new Date('2026-03-25T12:00:00Z') }] });
const b6Draft = () => ({ messages: [{ raw: 'Subject: draft with file\r\nMessage-ID: <b6-draft@example.com>\r\n' + mime('mixed', ['Content-Type: text/plain\r\n\r\nDraft text here', 'Content-Type: application/pdf; name=d.pdf\r\n\r\nx']), flags: ['\\Draft', '\\Seen'], internaldate: new Date('2026-01-01T12:00:00Z') }] });
const B6_STORAGE = {
  gmail: () => ({
    INBOX: b6Inbox(),
    '': {
      separator: '/',
      folders: {
        '[Gmail]': {
          flags: ['\\Noselect'],
          folders: { Drafts: { 'special-use': '\\Drafts', ...b6Draft() }, Trash: { 'special-use': '\\Trash', ...needle('trash') }, Spam: { 'special-use': '\\Junk', ...needle('junk') } },
        },
        Archive: b6Archive(),
      },
    },
  }),
  plain: () => ({
    INBOX: b6Inbox(),
    'INBOX.': { separator: '.', folders: { Drafts: b6Draft(), Trash: needle('trash'), Junk: needle('junk'), Archive: b6Archive() } },
  }),
};

for (const layout of Object.keys(LAYOUTS)) {
  const archive = layout === 'gmail' ? 'Archive' : 'INBOX.Archive';
  const drafts = LAYOUTS[layout].drafts;

  describe(`${layout} layout: listing and search (B6)`, () => {
    let imap;
    let port;
    let mcp;
    const fetches = [];
    const recordFetches = (server) => {
      const original = server.getCommandHandler('UID FETCH');
      server.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
        fetches.push(String(data));
        return original(connection, parsed, data, callback);
      });
    };
    before(async () => {
      imap = hoodiecrow({ storage: B6_STORAGE[layout](), plugins: [...LAYOUTS[layout].plugins, recordFetches] });
      await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
      port = imap.address().port;
      mcp = await connectMcp(envFor(port));
    });
    after(async () => {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    });
    const byUid = (res) => Object.fromEntries(res.messages.map((m) => [m.uid, m]));

    it('lists seen, flagged and previews: quoted-printable UTF-8, base64 ISO-8859-1, HTML-only', async () => {
      const res = await call(mcp, 'list_emails', { limit: 100 });
      assert.ok(!res.error, res.error);
      const m = byUid(res);
      assert.equal(m[6].preview, 'Café € softbreak next line');
      assert.equal(m[7].preview, 'Olé señor, café');
      assert.equal(m[8].preview, 'Hello bold & world €', 'tags, head, comments and script are gone');
      assert.equal(m[11].preview, 'Plain part wins', 'the text/plain part, not the HTML');
      assert.equal(m[2].preview, 'Logo below', 'HTML inside multipart/related');
      assert.equal(m[9].preview, LONG_WORDS.trim().slice(0, 160), 'at most 160 characters');
      assert.equal(m[10].flagged, true);
      assert.equal(m[10].seen, false);
      assert.equal(m[1].flagged, false);
      assert.deepEqual(m[10].flags, ['\\Flagged'], 'flags stay');
    });

    it('reads previews with BODY.PEEK, at most 4 KB per message, and does not set \\Seen', async () => {
      fetches.length = 0;
      await call(mcp, 'list_emails', { limit: 100 });
      const content = fetches.filter((d) => /BODY(\.PEEK)?\[/i.test(d));
      assert.ok(content.length > 0, 'previews were fetched');
      for (const d of content) {
        assert.match(d, /BODY\.PEEK\[[\d.]+\]<0\.4096>/i, `a peek of at most 4096 bytes: ${d}`);
        assert.doesNotMatch(d, /BODY\[|BODY\.PEEK\[\]|BODY\.PEEK\[TEXT\]/i, `no whole-message or unpeeked fetch: ${d}`);
      }
      assert.ok((await inspect(port, 'INBOX')).every((msg) => !msg.flags.includes('\\Seen')), 'nothing marked read');
    });

    it('previews: false omits previews and fetches no content', async () => {
      fetches.length = 0;
      const res = await call(mcp, 'list_emails', { previews: false });
      assert.ok(res.messages.length > 0);
      assert.ok(res.messages.every((msg) => !('preview' in msg) && typeof msg.has_attachments === 'boolean'));
      assert.equal(fetches.filter((d) => /BODY(\.PEEK)?\[/i.test(d)).length, 0);
      assert.match((await call(mcp, 'list_emails', { previews: 'no' })).error, /previews must be true or false/);
      for (const [tool, args] of [['search_emails', { all_folders: true, limit: 100 }], ['search_emails', { subject: 'b6' }], ['list_drafts', {}]]) {
        fetches.length = 0;
        const off = await call(mcp, tool, { ...args, previews: false });
        assert.ok(off.messages.length > 0, tool);
        assert.ok(off.messages.every((msg) => !('preview' in msg)), `${tool} ${JSON.stringify(args)}: no preview`);
        assert.equal(fetches.filter((d) => /BODY(\.PEEK)?\[/i.test(d)).length, 0, `${tool} ${JSON.stringify(args)}: no content fetched`);
      }
    });

    it('applies the attachment rule to each step-0 case', async () => {
      const m = byUid(await call(mcp, 'list_emails', { limit: 100 }));
      const got = Object.fromEntries([1, 2, 3, 4, 5, 6, 8, 11].map((uid) => [uid, m[uid].has_attachments]));
      // 1 disposition attachment, 2 embedded image only, 3 inline with a filename, 4 text/csv after the body,
      // 5 a Content-Type name only; 6, 8 and 11 have only body text.
      assert.deepEqual(got, { 1: true, 2: false, 3: true, 4: true, 5: true, 6: false, 8: false, 11: false });
    });

    it('get_email marks the embedded image and indexes attachments', async () => {
      const related = await call(mcp, 'get_email', { uid: 2 });
      assert.deepEqual(related.attachments, [
        { index: 0, filename: 'logo.png', content_type: 'image/png', size: 6, disposition: 'inline', embedded: true },
      ]);
      const pdf = await call(mcp, 'get_email', { uid: 1 });
      assert.deepEqual(pdf.attachments, [{ index: 0, filename: 'a.pdf', content_type: 'application/pdf', size: 4, disposition: 'attachment' }]);
      const csv = await call(mcp, 'get_email', { uid: 4 });
      assert.equal(csv.attachments.length, 1);
      assert.equal(csv.attachments[0].content_type, 'text/csv');
      assert.equal(csv.text.trim(), 'The numbers', 'the csv is not the body');
      assert.equal((await call(mcp, 'get_email', { uid: 5 })).attachments[0].filename, 'x.pdf');
      assert.equal((await call(mcp, 'get_email', { uid: 3 })).attachments[0].embedded, undefined, 'inline, but not embedded');
    });

    it('list_drafts carries the same fields', async () => {
      const res = await call(mcp, 'list_drafts');
      assert.equal(res.messages.length, 1);
      assert.equal(res.messages[0].has_attachments, true);
      assert.equal(res.messages[0].preview, 'Draft text here');
      assert.equal(res.messages[0].seen, true);
      const draft = await call(mcp, 'get_draft', { uid: res.messages[0].uid });
      assert.deepEqual(draft.attachments, [{ index: 0, filename: 'd.pdf', content_type: 'application/pdf', size: 1 }], 'get_draft uses the same rule');
    });

    it('a one-folder listing or search names its folder', async () => {
      assert.equal((await call(mcp, 'list_emails', { previews: false })).folder, 'INBOX');
      assert.equal((await call(mcp, 'search_emails', { folder: archive, text: 'needle', previews: false })).folder, archive);
    });

    it('search_emails: flagged and text', async () => {
      assert.deepEqual((await call(mcp, 'search_emails', { flagged: true })).messages.map((m) => m.uid), [10]);
      const unflagged = (await call(mcp, 'search_emails', { flagged: false, limit: 100 })).messages.map((m) => m.uid);
      assert.equal(unflagged.length, 10);
      assert.ok(!unflagged.includes(10));
      assert.deepEqual((await call(mcp, 'search_emails', { text: 'zebra' })).messages.map((m) => m.uid), [10], 'a header');
      assert.deepEqual((await call(mcp, 'search_emails', { text: 'quokka' })).messages.map((m) => m.uid), [9], 'the body');
      assert.match((await call(mcp, 'search_emails', { flagged: 'yes' })).error, /flagged must be true or false/);
      assert.match((await call(mcp, 'search_emails', { text: 'a\r\nb' })).error, /text must be one line/);
      assert.match((await call(mcp, 'search_emails', { text: 7 })).error, /text must be text/);
      assert.match((await call(mcp, 'search_emails', { subject: 'x'.repeat(1001) })).error, /at most 1000 characters/);
      // Characters are code points, as the schema's maxLength counts them: 1,000 emoji are 2,000 UTF-16 units.
      const emoji = await call(mcp, 'search_emails', { subject: '\u{1F600}'.repeat(1000) });
      assert.ok(!emoji.error, emoji.error);
      assert.deepEqual(emoji.messages, []);
      assert.match((await call(mcp, 'search_emails', { subject: '\u{1F600}'.repeat(1001) })).error, /at most 1000 characters/);
      const blank = await call(mcp, 'search_emails', { subject: '   ', limit: 100, previews: false });
      assert.equal(blank.total_matches, 11, 'a blank criterion is not given');
    });

    it('search_emails: has_attachment checks the newest matches by structure', async () => {
      const yes = await call(mcp, 'search_emails', { has_attachment: true });
      assert.deepEqual(yes.messages.map((m) => m.uid), [5, 4, 3, 1]);
      assert.equal(yes.scanned, 11);
      assert.equal(yes.scan_limit_reached, undefined);
      assert.equal(yes.total_matches, undefined, 'only the scanned messages are known');
      assert.equal(yes.structure_unavailable, undefined, 'the server gave every structure');
      const two = await call(mcp, 'search_emails', { has_attachment: true, limit: 2 });
      assert.deepEqual(two.messages.map((m) => m.uid), [5, 4]);
      const no = await call(mcp, 'search_emails', { has_attachment: false, limit: 100 });
      assert.deepEqual(no.messages.map((m) => m.uid), [11, 10, 9, 8, 7, 6, 2]);
      const combined = await call(mcp, 'search_emails', { has_attachment: true, text: 'attached' });
      assert.deepEqual(combined.messages.map((m) => m.uid), [1]);
      assert.equal(combined.scanned, 1, 'only the SEARCH matches are checked');
    });

    it('search_emails: has_attachment stops at the scan cap and says so', async () => {
      const server = createServer({ ...loadConfig(envFor(port)), attachmentScanLimit: 3 });
      const capped = new Client({ name: 'test', version: '1.0.0' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), capped.connect(b)]);
      try {
        const res = await call(capped, 'search_emails', { has_attachment: true });
        assert.deepEqual(res.messages, [], 'UIDs 11, 10 and 9 have none');
        assert.equal(res.scanned, 3);
        assert.equal(res.scan_limit_reached, true);
        assert.equal(res.structure_unavailable, undefined, 'the server gave every structure');
        const found = await call(capped, 'search_emails', { has_attachment: false, limit: 2 });
        assert.deepEqual(found.messages.map((m) => m.uid), [11, 10]);
        assert.equal(found.scan_limit_reached, undefined, 'limit was reached first');
        const every = await call(capped, 'search_emails', { has_attachment: true, all_folders: true });
        assert.equal(every.scanned, 3, 'one cap for the whole call, not one per folder');
        assert.equal(every.scan_limit_reached, true);
        assert.deepEqual(every.messages, []);
        assert.deepEqual(every.folders_searched, ['INBOX'], 'only the folder the budget reached');
        assert.ok(every.folders_not_scanned.includes(archive) && every.folders_not_scanned.includes(drafts), every.folders_not_scanned.join(', '));
      } finally {
        await capped.close();
      }
    });

    it('search_emails: a folder whose matches use up the scan cap exactly leaves the next folders not scanned, and says so', async () => {
      // INBOX has 11 matches: a cap of 11 is spent with nothing left over, so the check stops between folders.
      const server = createServer({ ...loadConfig(envFor(port)), attachmentScanLimit: 11 });
      const exact = new Client({ name: 'test', version: '1.0.0' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), exact.connect(b)]);
      try {
        const inbox = await call(exact, 'search_emails', { has_attachment: true });
        assert.deepEqual([inbox.scanned, inbox.scan_limit_reached], [11, undefined], 'one folder: every match was checked');
        const every = await call(exact, 'search_emails', { has_attachment: true, all_folders: true });
        assert.equal(every.scanned, 11);
        assert.equal(every.scan_limit_reached, true, 'the folders after INBOX were never checked');
        assert.deepEqual(every.folders_searched, ['INBOX']);
        assert.ok(every.folders_not_scanned.includes(archive), JSON.stringify(every.folders_not_scanned));
        assert.deepEqual(every.messages.map((m) => m.uid), [5, 4, 3, 1]);
      } finally {
        await exact.close();
      }
    });

    it('search_emails: all_folders skips Trash and Junk and merges newest first by date', async () => {
      const res = await call(mcp, 'search_emails', { all_folders: true, text: 'needle', folder: 'Nowhere' });
      assert.ok(!res.error, res.error);
      assert.deepEqual(
        res.messages.map((m) => [m.folder, m.subject]),
        [[archive, 'archived needle'], ['INBOX', 'b6 message 10 zebra']],
        'Archive (20 March) before INBOX (10 March); Trash and Junk left out'
      );
      assert.equal(res.folders_searched[0], 'INBOX');
      assert.ok(res.folders_searched.includes(archive));
      assert.ok(res.folders_searched.every((f) => !/trash|junk|spam|^\[Gmail\]$/i.test(f)), res.folders_searched.join(', '));
      assert.equal(res.total_matches, 2);
      assert.equal(res.messages[0].preview, 'needle archived');
      const merged = await call(mcp, 'search_emails', { all_folders: true, limit: 3, previews: false });
      assert.deepEqual(
        merged.messages.map((m) => [m.folder, m.uid]),
        [[archive, 1], ['INBOX', 11], ['INBOX', 10]],
        'limit applies to the merged list; INBOX 11 is listed once, from INBOX'
      );
      assert.equal(merged.duplicates_skipped, 1);
      const files = await call(mcp, 'search_emails', { all_folders: true, has_attachment: true, limit: 100 });
      assert.deepEqual(
        files.messages.map((m) => [m.folder, m.uid]),
        [['INBOX', 5], ['INBOX', 4], ['INBOX', 3], ['INBOX', 1], [archive, 2], [drafts, 1]],
        'Drafts is searched too'
      );
      assert.equal(files.scanned, 15, 'INBOX 11, Archive 3 and Drafts 1');
      assert.equal(files.structure_unavailable, undefined, 'the server gave every structure');
      assert.ok((await inspect(port, archive)).every((msg) => !msg.flags.includes('\\Seen')), 'nothing marked read');
    });
  });

  describe(`${layout} layout: bulk mark and move (B7)`, () => {
    const L = LAYOUTS[layout];
    let imap;
    let port;
    let mcp;
    // Every mutating command the server receives, as sent: proves each names one UID
    const mutations = [];
    // Every SEARCH the server receives: the bulk form's existence check is one command for the whole list
    const searches = [];
    const record = (commands, into) => (server) => {
      for (const command of commands) {
        const original = server.getCommandHandler(command);
        if (!original) continue;
        server.setCommandHandler(command, (connection, parsed, data, callback) => {
          into.push(String(data));
          return original(connection, parsed, data, callback);
        });
      }
    };
    const recordMutations = record(['UID STORE', 'UID MOVE', 'UID COPY', 'UID EXPUNGE', 'STORE', 'MOVE', 'COPY', 'EXPUNGE'], mutations);
    const recordSearches = record(['UID SEARCH', 'SEARCH'], searches);
    before(async () => {
      imap = await startImap(layout, [recordMutations, recordSearches]);
      port = imap.address().port;
      mcp = await connectMcp(envFor(port));
    });
    after(async () => {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    });
    const flagsOf = async (folder) => Object.fromEntries((await inspect(port, folder)).map((m) => [m.uid, m.flags.sort()]));
    /** Each mutating command recorded since `from` names exactly one UID, and that UID is in `allowed`. */
    const assertOneUidEach = (from, allowed) => {
      const sent = mutations.slice(from);
      assert.ok(sent.length, 'some command was recorded');
      for (const line of sent) {
        // The tools always send the UID form ({ uid: true }); a bare STORE/MOVE/COPY/EXPUNGE is a failure here
        const m = /^\S+ UID (?:STORE|MOVE|COPY|EXPUNGE) (\S+)/i.exec(line);
        assert.ok(m, `recognised: ${line}`);
        assert.match(m[1], /^\d+$/, `one UID, no set or range: ${line}`);
        assert.ok(allowed.includes(Number(m[1])), `UID ${m[1]} was listed: ${line}`);
      }
    };

    it('marks 5 listed UIDs in one call: 2 missing are not_found, the rest updated, neighbours untouched', async () => {
      const before = await flagsOf('INBOX');
      const from = mutations.length;
      const res = await call(mcp, 'mark_email', { uids: [3, 998, 5, 7, 999], seen: true, flagged: true });
      assert.ok(!res.error, res.error);
      assert.deepEqual(res, {
        updated: [3, 5, 7],
        not_found: [998, 999],
        folder: 'INBOX',
        flags_added: ['\\Seen', '\\Flagged'],
        flags_removed: [],
      });
      const after = await flagsOf('INBOX');
      for (const uid of [3, 5, 7]) assert.deepEqual(after[uid], ['\\Flagged', '\\Seen'], `UID ${uid}`);
      for (const uid of Object.keys(before).filter((u) => ![3, 5, 7].includes(Number(u)))) {
        assert.deepEqual(after[uid], before[uid], `UID ${uid} keeps its flags`);
      }
      assertOneUidEach(from, [3, 5, 7]);
      const cleared = await call(mcp, 'mark_email', { uids: [3, 5], seen: false, flagged: false });
      assert.deepEqual([cleared.updated, cleared.flags_added, cleared.flags_removed], [[3, 5], [], ['\\Seen', '\\Flagged']]);
      const again = await flagsOf('INBOX');
      assert.deepEqual([again[3], again[5], again[7]], [[], [], ['\\Flagged', '\\Seen']]);
    });

    it('duplicates collapse, in the order first given', async () => {
      const from = mutations.length;
      const res = await call(mcp, 'mark_email', { uids: [10, '9', 10, 9, ' 10 '], flagged: true });
      assert.deepEqual([res.updated, res.not_found], [[10, 9], []]);
      assert.equal(mutations.length - from, 2, 'one STORE per message');
      assertOneUidEach(from, [9, 10]);
    });

    it('validates uid/uids and every entry before touching anything', async () => {
      const before = await flagsOf('INBOX');
      const from = mutations.length;
      const many = Array.from({ length: 201 }, (_, i) => i + 1);
      // Strings, 0 and lists over 200 break the schema (items: integer, minimum: 1; maxItems: 200): only a client that
      // skips schema validation, like this one, sends them, and the server must still refuse them
      const cases = [
        [{ uid: 3, uids: [5] }, /Give uid or uids, not both/],
        [{}, /Give uid \(one message\) or uids/],
        [{ uids: many }, /uids must have 1 to 200 entries \(got 201\)/],
        // counted as given: 201 entries are refused even though they are 200 UIDs once the duplicate is dropped
        [{ uids: [...many.slice(0, 200), 1] }, /uids must have 1 to 200 entries \(got 201\)/],
        [{ uids: [] }, /uids must have 1 to 200 entries \(got 0\)/],
        [{ uids: '1:*' }, /uids must be a list of UIDs/],
        [{ uids: [3, '1:*'] }, /uids\[1\] must be a single positive integer UID \(got "1:\*"\)/],
        [{ uids: [3, 5, '1,2'] }, /uids\[2\] must be a single positive integer UID/],
        [{ uids: ['*'] }, /uids\[0\] must be a single positive integer UID/],
        [{ uids: [3, 0] }, /uids\[1\] must be a single positive integer UID/],
        [{ uids: [998, 999] }, /None of the listed UIDs is in "INBOX" \(998, 999\)/],
      ];
      for (const [args, error] of cases) {
        assert.match((await call(mcp, 'mark_email', { ...args, seen: true })).error ?? '', error, `mark_email ${JSON.stringify(args).slice(0, 60)}`);
        assert.match(
          (await call(mcp, 'move_email', { ...args, target_folder: L.archive })).error ?? '',
          error,
          `move_email ${JSON.stringify(args).slice(0, 60)}`
        );
      }
      assert.equal(mutations.length, from, 'no STORE, MOVE, COPY or EXPUNGE was sent');
      assert.deepEqual(await flagsOf('INBOX'), before, 'nothing changed');
      const searchesFrom = searches.length;
      const ok200 = await call(mcp, 'mark_email', { uids: [...many.slice(0, 199), 3], seen: true });
      assert.ok(!ok200.error, ok200.error);
      assert.equal(searches.length - searchesFrom, 1, 'one UID SEARCH checks all 200');
      assert.deepEqual(ok200.not_found, many.slice(31, 199), '200 entries are allowed; UIDs 32 to 199 are missing');
    });

    it('moves 5 listed UIDs; the target holds them and nothing else moved', async () => {
      const inboxBefore = await inspect(port, 'INBOX');
      const from = mutations.length;
      const res = await call(mcp, 'move_email', { uids: [13, 15, 17, 19, 21], target_folder: L.archive });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.moved, res.not_found, res.partial, res.failed], [[13, 15, 17, 19, 21], [], undefined, undefined]);
      assert.deepEqual([res.from, res.to], ['INBOX', L.archive]);
      const archive = await inspect(port, L.archive);
      assert.deepEqual(
        archive.map((m) => m.parsed.subject).sort(),
        ['Message 13', 'Message 15', 'Message 17', 'Message 19', 'Message 21']
      );
      const inbox = await inspect(port, 'INBOX');
      if (layout === 'gmail') {
        assert.deepEqual(Object.values(res.source_message), Array(5).fill('removed'));
        assert.deepEqual(Object.keys(res.new_uids).map(Number), [13, 15, 17, 19, 21]);
        for (const [old, fresh] of Object.entries(res.new_uids)) {
          assert.equal(archive.find((m) => m.uid === fresh)?.parsed.subject, `Message ${old}`, `new_uids[${old}]`);
        }
        assert.equal(inbox.length, inboxBefore.length - 5);
        assert.ok(!inbox.some((m) => [13, 15, 17, 19, 21].includes(m.uid)));
      } else {
        assert.equal(res.new_uids, null, 'no COPYUID without UIDPLUS');
        assert.deepEqual(Object.keys(res.source_message).map(Number), [13, 15, 17, 19, 21]);
        for (const message of Object.values(res.source_message)) assert.match(message, /^flagged \\Deleted in the source folder/);
        assert.equal(inbox.length, inboxBefore.length, 'nothing expunged');
        for (const uid of [13, 15, 17, 19, 21]) assert.ok(inbox.find((m) => m.uid === uid).flags.includes('\\Deleted'));
      }
      for (const m of inbox.filter((msg) => ![13, 15, 17, 19, 21].includes(msg.uid))) {
        const was = inboxBefore.find((b) => b.uid === m.uid);
        assert.deepEqual(m.flags.sort(), was.flags.sort(), `UID ${m.uid} keeps its flags`);
      }
      assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'the other \\Deleted message survives');
      assertOneUidEach(from, [13, 15, 17, 19, 21]);
    });

    it('a bulk move skips UIDs that are not in the folder', async () => {
      const res = await call(mcp, 'move_email', { uids: [23, 13, 25], target_folder: L.archive });
      assert.ok(!res.error, res.error);
      // On gmail 13 is gone; on plain it is still there, flagged \Deleted, and is copied again as one UID would be
      assert.deepEqual(res.moved, layout === 'gmail' ? [23, 25] : [23, 13, 25]);
      assert.deepEqual(res.not_found, layout === 'gmail' ? [13] : []);
    });

    it('the schemas and descriptions state the bulk form; delete_email stays single (D4)', async () => {
      const { tools } = await mcp.listTools();
      const tool = (name) => tools.find((t) => t.name === name);
      for (const name of ['mark_email', 'move_email']) {
        const { properties, required = [] } = tool(name).inputSchema;
        assert.deepEqual([properties.uids.type, properties.uids.items, properties.uids.minItems, properties.uids.maxItems], ['array', { type: 'integer', minimum: 1 }, 1, 200], name);
        assert.ok(!required.includes('uid'), `${name}: uid is optional now`);
        assert.match(tool(name).description, /one email \(uid\), or many \(uids\)/, name);
      }
      assert.deepEqual(tool('move_email').inputSchema.required, ['target_folder']);
      assert.match(tool('move_email').description, /partial: true there means the UIDs in partial_uids were copied but are still in the source folder: do not retry those/);
      assert.match(tool('move_email').description, /not_attempted lists the UIDs left untouched because the connection was lost/);
      assert.match(tool('move_email').description, /"its state is unknown" where the connection was lost during it \("The connection was lost while moving UID <uid> to "<folder>" \(its state is unknown: check both folders before retrying\)": it may have been copied or moved\)/);
      assert.doesNotMatch(tool('move_email').description, /failed gives the reason for each UID the server refused \(nothing changed/);
      assert.match(tool('mark_email').description, /not_updated \(the server refused a change for those, or the connection was lost during it; the other change may have been made; marking them again is safe\) and not_attempted/);
      assert.match(tool('mark_email').description, /flags_added and flags_removed are the changes asked for, made on the updated UIDs/);
      assert.equal(tool('delete_email').inputSchema.properties.uids, undefined);
      const inboxBefore = await inspect(port, 'INBOX');
      for (const args of [{ uids: [3] }, { uid: 3, uids: [3, 5] }]) {
        assert.equal((await call(mcp, 'delete_email', args)).error, 'Error: delete_email deletes one message at a time: give uid, not uids', JSON.stringify(args));
      }
      assert.equal((await inspect(port, 'INBOX')).length, inboxBefore.length, 'nothing deleted');
    });

    it('the single uid form returns what it returned before', async () => {
      const marked = await call(mcp, 'mark_email', { uid: 27, flagged: true });
      assert.deepEqual(Object.keys(marked), ['uid', 'folder', 'flags']);
      const moved = await call(mcp, 'move_email', { uid: 27, target_folder: L.archive });
      assert.deepEqual(Object.keys(moved), ['moved', 'uid', 'from', 'to', 'new_uid', 'source_message']);
      assert.equal(moved.moved, true);
    });
  });
}

describe('listing and all_folders on awkward accounts', () => {
  /** A server with `storage` (the gmail B6 mailbox by default) and `plugins`, and an MCP client on it. */
  const withServer = async (plugins, test, storage = B6_STORAGE.gmail()) => {
    const server = hoodiecrow({ storage, plugins: [...LAYOUTS.gmail.plugins, ...plugins] });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const mcp = await connectMcp(envFor(server.address().port));
    try {
      await test(mcp);
    } finally {
      await mcp.close();
      await new Promise((resolve) => server.close(resolve));
    }
  };
  /** Wraps the server's UID FETCH: `seen` gets each command's text, `items` may rewrite the requested items. */
  const onFetch = ({ seen, items }) => (server) => {
    const original = server.getCommandHandler('UID FETCH');
    server.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
      if (seen) seen.push(String(data));
      if (items && Array.isArray(parsed.attributes?.[1])) parsed.attributes[1] = items(parsed.attributes[1]);
      return original(connection, parsed, data, callback);
    });
  };
  const isStructure = (a) => a && a.type === 'ATOM' && /^BODYSTRUCTURE$/i.test(a.value);

  it('a lost connection fails an all_folders search instead of listing the folder as failed', async () => {
    const drop = (server) => {
      const original = server.getCommandHandler('EXAMINE');
      server.setCommandHandler('EXAMINE', (connection, parsed, data, callback) => {
        if (!/Archive/.test(String(data))) return original(connection, parsed, data, callback);
        connection.socket.destroy();
        return callback();
      });
    };
    await withServer([drop], async (mcp) => {
      // previews: false, so no later step trips over the closed connection first.
      const res = await call(mcp, 'search_emails', { all_folders: true, text: 'needle', previews: false });
      assert.ok(res.error, JSON.stringify(res));
      assert.equal(res.messages, undefined);
    });
  });

  it('reads flags case-insensitively and skips \\NonExistent folders', async () => {
    const storage = {
      INBOX: { messages: [{ raw: 'Subject: lower\r\nMessage-ID: <lower@example.com>\r\n\r\nlower-case flags', flags: ['\\seen', '\\FLAGGED'] }] },
      '': { separator: '/', folders: { Ghost: { flags: ['\\NonExistent'] }, Real: {} } },
    };
    await withServer([], async (mcp) => {
      const [msg] = (await call(mcp, 'list_emails')).messages;
      assert.equal(msg.seen, true);
      assert.equal(msg.flagged, true);
      const res = await call(mcp, 'search_emails', { all_folders: true });
      assert.ok(!res.error, res.error);
      assert.ok(res.folders_searched.includes('Real'));
      assert.ok(!res.folders_searched.includes('Ghost'), res.folders_searched.join(', '));
      assert.equal(res.folders_failed, undefined, 'Ghost is not tried at all');
    }, storage);
  });

  it('without a body structure, get_email lists mailparser\'s attachments and a listing leaves has_attachments out', async () => {
    await withServer([onFetch({ items: (list) => list.filter((a) => !isStructure(a)) })], async (mcp) => {
      const pdf = await call(mcp, 'get_email', { uid: 1 });
      assert.ok(!pdf.error, pdf.error);
      assert.deepEqual(pdf.attachments, [{ filename: 'a.pdf', content_type: 'application/pdf', size: 4, disposition: 'attachment' }]);
      const res = await call(mcp, 'list_emails', { limit: 100 });
      assert.equal(res.messages.length, 11);
      assert.ok(res.messages.every((m) => !('has_attachments' in m) && m.preview === ''), JSON.stringify(res.messages[0]));
      for (const want of [true, false]) {
        const scan = await call(mcp, 'search_emails', { has_attachment: want, limit: 100 });
        assert.deepEqual(scan.messages, [], `has_attachment: ${want} lists nothing it could not check`);
        assert.equal(scan.scanned, 11);
        assert.equal(scan.structure_unavailable, 11, `has_attachment: ${want} says why nothing was found`);
      }
    });
  });

  it('some messages without a structure: they are counted in structure_unavailable, the rest are judged and listed', async () => {
    // The server leaves BODYSTRUCTURE out of its FETCH answer for UIDs 4 (an attachment) and 2 (none) only.
    const withoutStructure = (uids) => (server) => {
      const original = server.getCommandHandler('UID FETCH');
      server.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
        const send = connection.send;
        connection.send = (response, command, p, d, message) => {
          const items = response?.attributes?.[2];
          if (Array.isArray(items) && uids.includes(message?.uid)) {
            const at = items.findIndex(isStructure);
            if (at !== -1) items.splice(at, 2);
          }
          return send.call(connection, response, command, p, d, message);
        };
        return original(connection, parsed, data, (...rest) => {
          connection.send = send;
          return callback(...rest);
        });
      });
    };
    await withServer([withoutStructure([4, 2])], async (mcp) => {
      const yes = await call(mcp, 'search_emails', { has_attachment: true, limit: 100 });
      assert.deepEqual(yes.messages.map((m) => m.uid), [5, 3, 1], 'UID 4 can not be judged: not listed');
      assert.deepEqual([yes.scanned, yes.structure_unavailable], [11, 2]);
      const no = await call(mcp, 'search_emails', { has_attachment: false, limit: 100 });
      assert.deepEqual(no.messages.map((m) => m.uid), [11, 10, 9, 8, 7, 6], 'UID 2 can not be judged either');
      assert.equal(no.structure_unavailable, 2);
      const listed = await call(mcp, 'list_emails', { limit: 100 });
      assert.deepEqual(listed.messages.filter((m) => !('has_attachments' in m)).map((m) => m.uid), [4, 2]);
    });
  });

  it('a message expunged between the SEARCH and the scan is not counted as scanned', async () => {
    // UID 7 matches the SEARCH but is gone from every FETCH answer, as when another client expunges it meanwhile.
    const gone = (server) => {
      server.fetchFilters.push((connection, message) => message.uid !== 7);
    };
    await withServer([gone], async (mcp) => {
      const res = await call(mcp, 'search_emails', { has_attachment: false, limit: 100 });
      assert.equal(res.scanned, 10, 'the 11 SEARCH matches less the one gone');
      assert.ok(!res.messages.some((m) => m.uid === 7));
    });
  });

  it('update_draft does not fetch the body structure it never shows', async () => {
    const seen = [];
    await withServer([onFetch({ seen })], async (mcp) => {
      const [draft] = (await call(mcp, 'list_drafts', { previews: false })).messages;
      seen.length = 0;
      const res = await call(mcp, 'update_draft', { uid: draft.uid, subject: 'renamed' });
      assert.ok(!res.error, res.error);
      assert.ok(seen.length > 0);
      assert.ok(seen.every((d) => !/BODYSTRUCTURE/i.test(d)), seen.join(' | '));
    });
  });

  it('lists a folder that cannot be opened in folders_failed and searches the rest', async () => {
    await withServer([refuse('EXAMINE', (data) => /Archive/.test(String(data)))], async (mcp) => {
      const res = await call(mcp, 'search_emails', { all_folders: true, text: 'needle' });
      assert.ok(!res.error, res.error);
      assert.deepEqual(res.folders_failed.map((f) => f.folder), ['Archive']);
      assert.ok(!res.folders_searched.includes('Archive'));
      assert.deepEqual(res.messages.map((m) => [m.folder, m.uid]), [['INBOX', 10]]);
    });
  });

  it('searches at most 100 folders and says when there were more', async () => {
    const folders = {};
    for (let i = 1; i <= 104; i++) folders[`F${String(i).padStart(3, '0')}`] = {};
    const server = hoodiecrow({ storage: { INBOX: {}, '': { separator: '/', folders } }, plugins: [] });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const mcp = await connectMcp(envFor(server.address().port));
    try {
      const res = await call(mcp, 'search_emails', { all_folders: true });
      assert.ok(!res.error, res.error);
      assert.equal(res.folders_searched.length, 100);
      assert.equal(res.folders_searched[0], 'INBOX');
      assert.equal(res.folder_limit_reached, true);
    } finally {
      await mcp.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('the attachment rule and previews, directly', () => {
  it('messageParts: message/rfc822 is one leaf; an attachment-marked image is attached; a lone PDF has no body', async () => {
    const { messageParts } = await import('../server.js');
    const parts = messageParts({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'multipart/related', childNodes: [
          { part: '1.1', type: 'text/html', parameters: { charset: 'utf-8' }, encoding: 'quoted-printable' },
          { part: '1.2', type: 'image/gif', id: '<a>', disposition: 'attachment', dispositionParameters: { filename: 'a.gif' } },
        ] },
        { part: '2', type: 'text/plain' },
        { part: '3', type: 'message/rfc822', childNodes: [{ part: '3', type: 'multipart/mixed', childNodes: [{ part: '3.1', type: 'text/plain' }] }] },
      ],
    });
    assert.deepEqual(parts.html, { part: '1.1', type: 'text/html', encoding: 'quoted-printable', charset: 'utf-8' });
    assert.equal(parts.text.part, '2', 'the first text/plain body part');
    assert.deepEqual(parts.attachments.map((a) => [a.index, a.part, a.content_type, a.embedded]), [[0, '1.2', 'image/gif', false], [1, '3', 'message/rfc822', false]]);
    const lone = messageParts({ type: 'application/pdf', parameters: { name: 'x.pdf' }, encoding: 'base64', size: 10 });
    assert.equal(lone.text, null);
    assert.equal(lone.attachments[0].part, '1');
  });

  it('previewText: an escape, group, character or tag cut off by the 4 KB fetch is dropped', async () => {
    const { previewText } = await import('../server.js');
    const qp = (s) => previewText(Buffer.from(s, 'latin1'), { type: 'text/plain', encoding: 'quoted-printable', charset: 'utf-8' });
    assert.equal(qp('Caf=C3=A9 =E2=82'), 'Café', 'a UTF-8 character cut off is left out');
    assert.equal(qp('ab=C'), 'ab');
    assert.equal(qp('ab='), 'ab');
    const b64 = previewText(Buffer.from(Buffer.from('hello world').toString('base64').slice(0, 10)), { type: 'text/plain', encoding: 'base64' });
    assert.equal(b64, 'hello', 'the cut-off group "d2" is dropped');
    const html = previewText(Buffer.from('<p>Kept</p><a href="http://x.example/very-long'), { type: 'text/html' });
    assert.equal(html, 'Kept');
    const style = previewText(Buffer.from('<style>p { color: red } and more css that never closes'), { type: 'text/html' });
    assert.equal(style, '');
    assert.equal(previewText(Buffer.from('a\u0007b\u202ec\u200bd'), { type: 'text/plain' }), 'a bcd', 'control, bidi and zero-width characters');
    assert.equal(previewText(Buffer.from([0x41, 0x80]), { type: 'text/plain', charset: 'x-unknown' }), 'A\ufffd', 'an unknown charset is read as UTF-8');
  });
});

describe('send_draft after the send', () => {
  const run = async (plugins, test, { mutate } = {}) => {
    const imap = await startImap('gmail', plugins);
    const port = imap.address().port;
    const smtp = await startSmtp({ onMessage: () => mutate?.(imap) });
    const mcp = await connectMcp(
      envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' })
    );
    try {
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'partial', body: 'x' });
      const uid = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'partial').uid;
      const res = await call(mcp, 'send_draft', { uid });
      assert.ok(!res.error, res.error);
      assert.equal(res.sent, true, 'sent stays true: the message went out');
      assert.equal(smtp.received.length, 1);
      await test(res, (await inspect(port, LAYOUTS.gmail.drafts)).find((m) => m.uid === uid));
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
      await new Promise((resolve) => imap.close(resolve));
    }
  };

  it('reports a failed Sent copy as partial, and still removes the draft', async () => {
    await run([refuse('APPEND', (data) => /Sent Mail/.test(data))], (res, left) => {
      assert.equal(res.partial, true);
      assert.match(res.sent_copy, /^failed: /);
      assert.equal(res.draft, 'removed');
      assert.equal(left, undefined);
    });
  });

  it('a draft only flagged \\Deleted is not partial on its own, but is when the Sent copy failed too', async () => {
    const flagged = 'flagged \\Deleted, not removed (your mail client will purge it)';
    await run([refuse('UID EXPUNGE')], (res, left) => {
      assert.equal(res.partial, undefined, 'sent, and the draft flagged: nothing to report');
      assert.equal(res.draft, flagged);
      assert.ok(left?.flags.includes('\\Deleted'));
    });
    await run([refuse('UID EXPUNGE'), refuse('APPEND', (data) => /Sent Mail/.test(data))], (res) => {
      assert.equal(res.partial, true, 'the failed Sent copy makes it partial, flagged draft or not');
      assert.match(res.sent_copy, /^failed: /);
      assert.equal(res.draft, flagged);
    });
  });

  it('reports a draft the server would not flag as partial, "do not retry"', async () => {
    await run([refuse('UID STORE', (data) => /\\Deleted/i.test(data))], (res, left) => {
      assert.equal(res.partial, true);
      assert.equal(res.sent_copy, `saved to "${LAYOUTS.gmail.sent}"`);
      assert.match(res.draft, /^not removed: .*do not retry: it was sent/);
      assert.ok(left && !left.flags.includes('\\Deleted'));
    });
  });

  it('does not remove a UID whose folder changed UIDVALIDITY during the send', async () => {
    const mutate = (imap) => {
      imap.getMailbox(LAYOUTS.gmail.drafts).uidvalidity += 1000;
    };
    await run([], (res, left) => {
      assert.equal(res.partial, true);
      assert.match(res.draft, /^not removed: the UIDVALIDITY of ".*" changed.*do not retry/);
      assert.ok(left && !left.flags.includes('\\Deleted'), 'nothing flagged under the new UIDVALIDITY');
    }, { mutate });
  });
});

describe('test helpers', () => {
  it('showArg cuts strings, numbers and bigints at 80 grapheme clusters and shows -0', () => {
    assert.equal(showArg('a'.repeat(80)), JSON.stringify('a'.repeat(80)));
    assert.equal(showArg('a'.repeat(81)), JSON.stringify(`${'a'.repeat(80)}...`));
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'; // one grapheme cluster, five code points
    assert.equal(showArg(family.repeat(81)), JSON.stringify(`${family.repeat(80)}...`), 'a ZWJ emoji is never split');
    assert.equal(showArg('e\u0301'.repeat(81)), JSON.stringify(`${'e\u0301'.repeat(80)}...`), 'nor a combining accent');
    assert.equal(showArg(10n ** 100n), `${'1'}${'0'.repeat(79)}...n`);
    assert.equal(showArg(12n), '12n');
    assert.equal(showArg(-0), '-0');
    assert.equal(showArg(1e21), '1e+21');
    assert.equal(showArg(undefined), 'undefined');
    assert.equal(showArg(null), '<null>');
    assert.equal(showArg(Symbol('s')), '<symbol>');
    assert.equal(showArg({ toString() { throw new Error('no'); } }), '<object>');
    assert.equal(showArg('x'.repeat(1e6)).length, 85, 'a long string is cut, not spread whole');
  });
});

describe('version', () => {
  it('VERSION matches package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(VERSION, pkg.version);
  });
});

describe('nodemailer content access', () => {
  it('buildRaw never reads a local file or fetches a URL, even when handed one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imap-mcp-secret-'));
    const secretFile = join(dir, 'secret.txt');
    writeFileSync(secretFile, 'SECRET');
    try {
      const base = { from: 'me@example.com', to: 'x@example.com', subject: 's' };
      await assert.rejects(buildRaw({ ...base, text: { path: secretFile } }, { keepBcc: false }), /File access rejected/);
      await assert.rejects(buildRaw({ ...base, html: { path: secretFile } }, { keepBcc: false }), /File access rejected/);
      await assert.rejects(
        buildRaw({ ...base, attachments: [{ path: secretFile }] }, { keepBcc: false }),
        /File access rejected/
      );
      await assert.rejects(buildRaw({ ...base, text: { href: 'http://127.0.0.1:9/' } }, { keepBcc: false }), /Url access rejected/);
      for (const field of ['alternatives', 'attachments']) {
        await assert.rejects(buildRaw({ ...base, text: 't', [field]: [{ href: 'http://127.0.0.1:9/' }] }, { keepBcc: false }), /Url access rejected/i, field);
      }
      for (const field of ['alternatives', 'icalEvent', 'amp', 'watchHtml', 'raw']) {
        const value = field === 'alternatives' ? [{ path: secretFile }] : { path: secretFile };
        await assert.rejects(buildRaw({ ...base, text: 't', [field]: value }, { keepBcc: false }), /File access rejected/i, field);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sendMessage never reads a local file or fetches a URL, even when handed one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imap-mcp-secret-'));
    const secretFile = join(dir, 'secret.txt');
    writeFileSync(secretFile, 'SECRET');
    const smtp = await startSmtp();
    try {
      const config = loadConfig(envFor(1, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' }));
      const base = { from: 'me@example.com', to: 'x@example.com', subject: 's' };
      await assert.rejects(sendMessage(config, { ...base, text: { path: secretFile } }), /File access rejected/i);
      await assert.rejects(sendMessage(config, { ...base, text: 't', html: { href: 'http://127.0.0.1:9/' } }), /Url access rejected/i);
      await assert.rejects(sendMessage(config, { ...base, text: 't', attachments: [{ path: secretFile }] }), /File access rejected/i);
      await assert.rejects(sendMessage(config, { ...base, raw: { path: secretFile } }), /File access rejected/i);
      assert.equal(smtp.received.length, 0, 'nothing reached the SMTP server');
      await sendMessage(config, { ...base, text: 'plain' });
      assert.equal(smtp.received.length, 1, 'a text message is sent');
    } finally {
      await new Promise((resolve) => smtp.server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('bounded reads: get_email and a reply\'s quote never fetch a huge source whole (B3 F8)', () => {
  /** A multipart message: `first` and `second` are its two parts' text, an attachment of `bytes` base64 bytes in between or after. */
  const big = (subject, bytes, textFirst) => {
    const line = `${'QUFB'.repeat(19)}\r\n`; // 78 bytes
    const att = 'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n' +
      `Content-Disposition: attachment; filename="big.bin"\r\n\r\n${line.repeat(Math.ceil(bytes / line.length))}`;
    const text = 'Content-Type: text/plain\r\n\r\nHello quote\r\n';
    return {
      raw: `From: Sam <sam@example.com>\r\nTo: me@example.com\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/ /g, '-')}@example.com>\r\n` +
        'MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="bb"\r\n\r\n' +
        (textFirst ? `--bb\r\n${text}--bb\r\n${att}` : `--bb\r\n${att}--bb\r\n${text}`) + '--bb--\r\n',
    };
  };
  let server;
  let mcp;
  const fetches = [];
  // While set, the server leaves RFC822.SIZE out of its FETCH answers (it is optional to answer for a server that
  // doesn't keep it), so only the bytes fetched tell a long message.
  let withoutSize = false;
  before(async () => {
    const storage = LAYOUTS.gmail.storage();
    storage.INBOX = {
      messages: [big('over the read limit', 50 * 1024 * 1024, true), big('quote first', 3 * 1024 * 1024, true), big('quote last', 3 * 1024 * 1024, false)],
    };
    const recordFetch = (s) => {
      const original = s.getCommandHandler('UID FETCH');
      s.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
        fetches.push(String(data));
        const send = connection.send;
        connection.send = (response, ...rest) => {
          const items = response?.attributes?.[2];
          if (withoutSize && Array.isArray(items)) {
            const at = items.findIndex((a) => a?.type === 'ATOM' && /^RFC822\.SIZE$/i.test(a.value));
            if (at !== -1) items.splice(at, 2);
          }
          return send.call(connection, response, ...rest);
        };
        return original(connection, parsed, data, (...done) => {
          connection.send = send;
          return callback(...done);
        });
      });
    };
    server = hoodiecrow({ storage, plugins: [...LAYOUTS.gmail.plugins, recordFetch] });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    mcp = await connectMcp(envFor(server.address().port));
  });
  after(async () => {
    await mcp.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('get_email refuses a message over 50 MiB, fetching at most 50 MiB and a byte of it; a smaller one reads whole', async () => {
    fetches.length = 0;
    const res = await call(mcp, 'get_email', { uid: 1 });
    assert.match(res.error ?? JSON.stringify(res), /^Error: UID 1 in "INBOX" is \d+ bytes; the most read whole is 52428800 bytes \(50 MiB\)\. .*download_attachment/);
    assert.ok(fetches.some((f) => f.includes('BODY.PEEK[]<0.52428801>')), fetches.join('\n'));
    const ok = await call(mcp, 'get_email', { uid: 2 });
    assert.equal(ok.text.trim(), 'Hello quote');
    assert.equal(ok.attachments[0].filename, 'big.bin');
  });

  it("a reply's quote reads at most 2 MiB of the original: text found there is quoted and marked cut, text after it is not", async () => {
    fetches.length = 0;
    const first = await call(mcp, 'create_draft', { reply_to_uid: 2, body: 'Thanks' });
    assert.ok(!first.error, first.error);
    assert.ok(fetches.some((f) => f.includes('BODY.PEEK[]<0.2097153>')), fetches.join('\n'));
    const last = await call(mcp, 'create_draft', { reply_to_uid: 3, body: 'Thanks' });
    assert.ok(!last.error, last.error);
    const drafts = await inspect(server.address().port, LAYOUTS.gmail.drafts);
    const text = (subject) => drafts.find((m) => m.parsed.subject === subject).parsed.text;
    assert.match(text('Re: quote first'), /^Thanks\n\nSam wrote:\n> Hello quote\n> \[quoted text truncated\]/);
    assert.equal(text('Re: quote last').trim(), 'Thanks\n\nSam wrote:\n> [quoted text truncated]', 'no text in the first 2 MiB: only the marker');
  });

  it('without the server\'s size (no RFC822.SIZE) the extra byte still tells a long message: refused, or its quote marked cut', async () => {
    withoutSize = true;
    try {
      fetches.length = 0;
      const res = await call(mcp, 'get_email', { uid: 1 });
      assert.match(res.error ?? JSON.stringify(res), /^Error: UID 1 in "INBOX" is over 52428800 bytes; the most read whole is 52428800 bytes \(50 MiB\)\. /);
      const ok = await call(mcp, 'get_email', { uid: 2 });
      assert.equal(ok.text.trim(), 'Hello quote');
      const reply = await call(mcp, 'create_draft', { reply_to_uid: 2, body: 'No size', subject: 'no size' });
      assert.ok(!reply.error, reply.error);
    } finally {
      withoutSize = false;
    }
    const drafts = await inspect(server.address().port, LAYOUTS.gmail.drafts);
    const quoted = drafts.find((m) => m.parsed.subject === 'Re: no size').parsed.text;
    assert.equal(quoted.trim(), 'No size\n\nSam wrote:\n> Hello quote\n> [quoted text truncated]');
  });
});

describe('SMTP failure after the message was handed over (D13)', () => {
  const UNKNOWN = /^Error: The SMTP connection failed after the message was handed over \(.+\), so it is unknown whether it was sent\. Check the Sent folder .* before retrying: a retry may send it twice\.$/;
  let imap;
  let port;
  before(async () => {
    imap = await startImap('gmail');
    port = imap.address().port;
  });
  after(async () => {
    await new Promise((resolve) => imap.close(resolve));
  });
  /** `fn(mcp, smtp)` with an MCP client sending through a startFailingSmtp(fail) server. */
  async function through(fail, fn) {
    const smtp = await startFailingSmtp(fail);
    const mcp = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' }));
    try {
      await fn(mcp, smtp);
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
    }
  }
  const draftLeft = async (subject) =>
    (await inspect(port, LAYOUTS.gmail.drafts)).filter((m) => m.parsed.subject === subject && !m.flags.includes('\\Deleted'));

  it('send_email and send_draft: a connection dropped after the data, before the reply, is "unknown whether it was sent"', async () => {
    await through('drop-after-data', async (mcp, smtp) => {
      const sent = await call(mcp, 'send_email', { to: 'a@example.com', subject: 'd13 email', body: 'x' });
      assert.match(sent.error ?? JSON.stringify(sent), UNKNOWN);
      assert.equal(smtp.state.messages, 1, 'the whole message reached the server');
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'd13 draft', body: 'x' });
      const [draft] = await draftLeft('d13 draft');
      const res = await call(mcp, 'send_draft', { uid: draft.uid });
      assert.match(res.error ?? JSON.stringify(res), UNKNOWN);
      assert.equal(smtp.state.messages, 2);
      assert.equal((await draftLeft('d13 draft')).length, 1, 'the draft is left as it was');
      assert.ok(!(await inspect(port, LAYOUTS.gmail.sent)).some((m) => /^d13 /.test(m.parsed.subject)), 'no Sent copy');
    });
  });

  it('a refusal before DATA, or a connection dropped on DATA, stays a plain error (nothing was handed over)', async () => {
    for (const fail of ['refuse-rcpt', 'drop-before-data']) {
      await through(fail, async (mcp, smtp) => {
        const sent = await call(mcp, 'send_email', { to: 'a@example.com', subject: `d13 ${fail}`, body: 'x' });
        assert.ok(sent.error, JSON.stringify(sent));
        assert.doesNotMatch(sent.error, /unknown whether/, fail);
        if (fail === 'refuse-rcpt') assert.match(sent.error, /550 No such user/);
        await call(mcp, 'create_draft', { to: 'a@example.com', subject: `d13 draft ${fail}`, body: 'x' });
        const [draft] = await draftLeft(`d13 draft ${fail}`);
        const res = await call(mcp, 'send_draft', { uid: draft.uid });
        assert.ok(res.error && !/unknown whether/.test(res.error), `${fail}: ${res.error}`);
        assert.equal(smtp.state.messages, 0, `${fail}: no message reached the server`);
        assert.ok(!smtp.state.commands.includes('DATA') || fail === 'drop-before-data', fail);
      });
    }
  });

  it('send_email and send_draft list the recipients the SMTP server accepted and rejected', async () => {
    const smtp = await startSmtp({ rejectRcpt: ['nobody@example.com'] });
    const mcp = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' }));
    try {
      const sent = await call(mcp, 'send_email', { to: 'a@example.com', cc: 'nobody@example.com', subject: 'd13 some', body: 'x' });
      assert.equal(sent.sent, true, sent.error);
      assert.deepEqual([sent.accepted, sent.rejected], [['a@example.com'], ['nobody@example.com']]);
      await call(mcp, 'create_draft', { to: 'nobody@example.com', bcc: 'b@example.com', subject: 'd13 some draft', body: 'x' });
      const [draft] = await draftLeft('d13 some draft');
      const res = await call(mcp, 'send_draft', { uid: draft.uid });
      assert.equal(res.sent, true, res.error);
      assert.deepEqual([res.accepted, res.rejected], [['b@example.com'], ['nobody@example.com']]);
      assert.equal(smtp.received.length, 2);
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
    }
  });

  it('a reply refusing the message after its data is a plain error too: the server said it was not taken', async () => {
    const refusing = await startSmtp({ rejectData: true });
    const mcp = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(refusing.port), SMTP_SECURE: 'false' }));
    try {
      const sent = await call(mcp, 'send_email', { to: 'a@example.com', subject: 'd13 refused', body: 'x' });
      assert.match(sent.error, /Message refused/);
      assert.doesNotMatch(sent.error, /unknown whether/);
    } finally {
      await mcp.close();
      await new Promise((resolve) => refusing.server.close(resolve));
    }
  });
});

describe('missing Drafts folder', () => {
  it('reports it instead of guessing a folder that does not exist', async () => {
    const server = hoodiecrow({ storage: { INBOX: {} }, plugins: [] });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const mcp = await connectMcp(envFor(server.address().port));
    const res = await call(mcp, 'create_draft', { to: 'a@example.com', subject: 's' });
    assert.match(res.error, /Could not find the drafts folder.*IMAP_DRAFTS_FOLDER/);
    await mcp.close();
    await new Promise((resolve) => server.close(resolve));
  });
});

describe('a server that refuses SEARCH', () => {
  it('reports an error instead of "no messages" or "not found"', async () => {
    const refuseSearch = (server) => {
      server.setCommandHandler('UID SEARCH', (connection, parsed, data, callback) => {
        connection.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Search disabled' }] }, 'UID SEARCH', parsed, data);
        callback();
      });
    };
    const server = await startImap('plain', [refuseSearch]);
    const mcp = await connectMcp(envFor(server.address().port));
    assert.match((await call(mcp, 'list_emails')).error, /refused to search "INBOX"/);
    assert.match((await call(mcp, 'search_emails', { subject: 'x' })).error, /refused to search/);
    assert.match((await call(mcp, 'mark_email', { uid: 1, seen: true })).error, /refused to search/);
    assert.match((await call(mcp, 'delete_email', { uid: 1 })).error, /refused to search/);
    await mcp.close();
    await new Promise((resolve) => server.close(resolve));
  });
});

describe('a reply reads the original\'s content only to quote it', () => {
  it('fetches BODY[] with the quote and not without it', async () => {
    const fetches = [];
    const countFetches = (server) => {
      const original = server.getCommandHandler('UID FETCH');
      server.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
        fetches.push(String(data));
        return original(connection, parsed, data, callback);
      });
    };
    const server = await startImap('gmail', [countFetches]);
    const mcp = await connectMcp(envFor(server.address().port));
    try {
      const content = () => fetches.filter((d) => /BODY(\.PEEK)?\[\]/i.test(d)).length;
      const unquoted = await call(mcp, 'create_draft', { reply_to_uid: 4, reply_to_folder: 'Odd', quote_original: false });
      assert.ok(!unquoted.error, unquoted.error);
      assert.ok(fetches.length > 0, 'the envelope was fetched');
      assert.equal(content(), 0, 'no content fetch without the quote');
      const quoted = await call(mcp, 'create_draft', { reply_to_uid: 4, reply_to_folder: 'Odd' });
      assert.ok(!quoted.error, quoted.error);
      assert.equal(content(), 1, 'one content fetch for the quote');
    } finally {
      await mcp.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('STARTTLS required (IMAP_REQUIRE_TLS, SMTP_REQUIRE_TLS)', () => {
  /** env without envFor's IMAP_REQUIRE_TLS/SMTP_REQUIRE_TLS (so both are at their default, true), plus `set`. */
  const tlsEnv = (env, set = {}) => {
    const { IMAP_REQUIRE_TLS, SMTP_REQUIRE_TLS, ...rest } = env;
    return { ...rest, ...set };
  };
  /** A hoodiecrow plugin recording each LOGIN/AUTHENTICATE and whether the connection was encrypted then. */
  const recordLogins = (logins) => (server) => {
    for (const command of ['LOGIN', 'AUTHENTICATE']) {
      const original = server.getCommandHandler(command);
      if (!original) continue;
      server.setCommandHandler(command, (connection, parsed, data, callback) => {
        logins.push({ command, secure: connection.secureConnection });
        return original(connection, parsed, data, callback);
      });
    }
  };
  const IMAP_REFUSED =
    'Error: The IMAP server did not offer STARTTLS, so the password was not sent. Use IMAP_TLS=true (port 993), or ' +
    'set IMAP_REQUIRE_TLS=false only for a trusted local server.';
  const SMTP_REFUSED =
    'Error: The SMTP server did not offer STARTTLS, so neither the password nor the message was sent. Use ' +
    'SMTP_SECURE=true (port 465), or set SMTP_REQUIRE_TLS=false only for a trusted local server.';

  async function withImapServer(plugins, fn, options = {}) {
    const logins = [];
    const server = hoodiecrow({ storage: LAYOUTS.plain.storage(), plugins: [...plugins, recordLogins(logins)], ...options });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await fn(server.address().port, logins);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('IMAP: a server without STARTTLS is refused by default, before LOGIN, naming the setting', async () => {
    await withImapServer([], async (port, logins) => {
      const mcp = await connectMcp(tlsEnv(envFor(port)));
      try {
        const res = await call(mcp, 'list_folders');
        assert.equal(res.error, IMAP_REFUSED);
        assert.doesNotMatch(res.error, /testpass/);
        assert.deepEqual(logins, [], 'the server never saw LOGIN');
      } finally {
        await mcp.close();
      }
    });
  });

  it('IMAP: with STARTTLS offered, the default logs in only after the upgrade', async () => {
    await withImapServer(['STARTTLS'], async (port, logins) => {
      const mcp = await connectMcp(tlsEnv(envFor(port, { IMAP_TLS_REJECT_UNAUTHORIZED: 'false' })));
      try {
        const res = await call(mcp, 'list_folders');
        assert.ok(!res.error, res.error);
        assert.ok(logins.length > 0 && logins.every((l) => l.secure === true), `LOGIN only over TLS: ${JSON.stringify(logins)}`);
      } finally {
        await mcp.close();
      }
    });
  });

  it('IMAP: a STARTTLS that fails (an untrusted certificate) is refused before LOGIN', async () => {
    await withImapServer(['STARTTLS'], async (port, logins) => {
      const mcp = await connectMcp(tlsEnv(envFor(port)));
      try {
        const res = await call(mcp, 'list_folders');
        assert.match(res.error, /^Error: STARTTLS with the IMAP server failed \(.+\), so the password was not sent\. If the server uses a self-signed certificate you trust \(a local bridge, say\), set IMAP_TLS_REJECT_UNAUTHORIZED=false; otherwise check its name and certificate\.$/);
        assert.doesNotMatch(res.error, /testpass/);
        assert.deepEqual(logins, [], 'the server never saw LOGIN');
      } finally {
        await mcp.close();
      }
    });
  });

  it('IMAP: IMAP_REQUIRE_TLS=false allows the plain connection', async () => {
    await withImapServer([], async (port, logins) => {
      const mcp = await connectMcp(tlsEnv(envFor(port), { IMAP_REQUIRE_TLS: 'false' }));
      try {
        const res = await call(mcp, 'list_folders');
        assert.ok(!res.error, res.error);
        assert.ok(logins.length > 0 && logins.every((l) => l.secure === false));
      } finally {
        await mcp.close();
      }
    });
  });

  it('IMAP: with IMAP_TLS=true the setting has no effect (TLS from the start)', async () => {
    await withImapServer([], async (port, logins) => {
      const mcp = await connectMcp(tlsEnv(envFor(port, { IMAP_TLS: 'true', IMAP_TLS_REJECT_UNAUTHORIZED: 'false' })));
      try {
        const res = await call(mcp, 'list_folders');
        assert.ok(!res.error, res.error);
        assert.ok(logins.length > 0 && logins.every((l) => l.secure === true));
      } finally {
        await mcp.close();
      }
    }, { secureConnection: true });
  });

  /** The SMTP tests' env: SMTP_REQUIRE_TLS at its default unless `set` names it; IMAP (the plain mock) stays off. */
  const smtpEnv = (imapPort, smtpPort, set = {}) =>
    tlsEnv(
      envFor(imapPort, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpPort), SMTP_SECURE: 'false' }),
      { IMAP_REQUIRE_TLS: 'false', ...set }
    );

  async function sendWith(smtpOptions, set, check) {
    const imap = await startImap('plain');
    const smtp = await startSmtp(smtpOptions);
    const mcp = await connectMcp(smtpEnv(imap.address().port, smtp.port, set));
    try {
      await check(await call(mcp, 'send_email', { to: 'friend@example.com', subject: 'tls', body: 'hello' }), smtp);
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
      await new Promise((resolve) => imap.close(resolve));
    }
  }
  it('SMTP: a server without STARTTLS is refused by default, before AUTH, and nothing is sent', async () => {
    await sendWith({}, {}, (res, smtp) => {
      assert.equal(res.error, SMTP_REFUSED);
      assert.doesNotMatch(res.error, /testpass/);
      assert.deepEqual(smtp.auths, [], 'the server never saw AUTH');
      assert.equal(smtp.received.length, 0);
    });
  });

  it('SMTP: send_draft is refused the same way and the draft stays', async () => {
    const imap = await startImap('gmail'); // UIDPLUS, so create_draft returns the UID
    const smtp = await startSmtp();
    const mcp = await connectMcp(smtpEnv(imap.address().port, smtp.port));
    try {
      const draft = await call(mcp, 'create_draft', { to: 'friend@example.com', subject: 'tls draft', body: 'hello' });
      assert.ok(!draft.error, draft.error);
      const res = await call(mcp, 'send_draft', { uid: draft.uid });
      assert.equal(res.error, SMTP_REFUSED);
      assert.deepEqual(smtp.auths, []);
      assert.equal(smtp.received.length, 0);
      const left = (await inspect(imap.address().port, LAYOUTS.gmail.drafts)).find((m) => m.uid === draft.uid);
      assert.ok(left && !left.flags.includes('\\Deleted'), 'the draft is untouched');
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
      await new Promise((resolve) => imap.close(resolve));
    }
  });

  it('SMTP: with STARTTLS offered, the default authenticates only after the upgrade and sends', async () => {
    await sendWith({ starttls: true }, { SMTP_TLS_REJECT_UNAUTHORIZED: 'false' }, (res, smtp) => {
      assert.ok(!res.error, res.error);
      assert.equal(res.sent, true);
      assert.ok(smtp.auths.length > 0 && smtp.auths.every((a) => a.secure === true), `AUTH only over TLS: ${JSON.stringify(smtp.auths)}`);
      assert.equal(smtp.received.length, 1);
    });
  });

  it('SMTP: a STARTTLS that fails (an untrusted certificate) stops before AUTH, naming the setting', async () => {
    await sendWith({ starttls: true }, {}, (res, smtp) => {
      // smtp-server's built-in certificate is self-signed (and has expired): untrusted either way
      assert.match(res.error, /^Error: STARTTLS with the SMTP server failed \(.*certificate.*\), so neither the password nor the message was sent\. If the server uses a self-signed certificate you trust \(a local bridge, say\), set SMTP_TLS_REJECT_UNAUTHORIZED=false; otherwise check its name and certificate\.$/);
      assert.doesNotMatch(res.error, /testpass/);
      assert.deepEqual(smtp.auths, []);
      assert.equal(smtp.received.length, 0);
    });
  });

  it('SMTP: a connection that never reached STARTTLS keeps its own error', async () => {
    const imap = await startImap('plain');
    const closed = await startSmtp();
    await new Promise((resolve) => closed.server.close(resolve)); // nothing listens on this port now
    const mcp = await connectMcp(smtpEnv(imap.address().port, closed.port));
    try {
      const res = await call(mcp, 'send_email', { to: 'friend@example.com', subject: 'tls', body: 'hello' });
      assert.ok(res.error, 'the send fails');
      assert.doesNotMatch(res.error, /STARTTLS/, 'a refused connection is not called a STARTTLS failure');
      assert.match(res.error, /ECONNREFUSED/, "the connection's own error");
      assert.doesNotMatch(res.error, /testpass/);
    } finally {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    }
  });

  it('SMTP: SMTP_REQUIRE_TLS=false allows the plain connection', async () => {
    await sendWith({}, { SMTP_REQUIRE_TLS: 'false' }, (res, smtp) => {
      assert.ok(!res.error, res.error);
      assert.ok(smtp.auths.length > 0 && smtp.auths.every((a) => a.secure === false));
      assert.equal(smtp.received.length, 1);
    });
  });

  it('SMTP: with SMTP_SECURE=true the setting has no effect (TLS from the start)', async () => {
    await sendWith({ secure: true }, { SMTP_SECURE: 'true', SMTP_TLS_REJECT_UNAUTHORIZED: 'false' }, (res, smtp) => {
      assert.ok(!res.error, res.error);
      assert.ok(smtp.auths.length > 0 && smtp.auths.every((a) => a.secure === true));
      assert.equal(smtp.received.length, 1);
    });
  });

  it('both default to true; values other than true/false are a startup problem', async () => {
    const { loadConfig: load, validateConfig } = await import('../server.js');
    const base = { IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p' };
    const cfg = load(base);
    assert.equal(cfg.imap.requireTls, true);
    assert.equal(cfg.smtp.requireTls, true);
    assert.equal(load({ ...base, IMAP_REQUIRE_TLS: ' ' }).imap.requireTls, true, 'blank is the default');
    const off = load({ ...base, IMAP_REQUIRE_TLS: 'False', SMTP_REQUIRE_TLS: ' FALSE ' });
    assert.deepEqual([off.imap.requireTls, off.smtp.requireTls], [false, false]);
    assert.deepEqual(validateConfig(off), []);
    assert.deepEqual(validateConfig(load({ ...base, IMAP_REQUIRE_TLS: 'TRUE', SMTP_REQUIRE_TLS: 'true' })), []);
    const problems = validateConfig(load({ ...base, IMAP_REQUIRE_TLS: 'no', SMTP_REQUIRE_TLS: '0' }));
    assert.deepEqual(problems, [
      'IMAP_REQUIRE_TLS must be true or false (got "no")',
      'SMTP_REQUIRE_TLS must be true or false (got "0")',
    ]);
  });
});

describe('configuration', () => {
  const base = { IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p' };
  it('reports invalid numbers instead of silently using defaults', async () => {
    const { loadConfig: load, validateConfig } = await import('../server.js');
    const problems = validateConfig(load({ ...base, IMAP_PORT: '0', MAX_BODY_CHARS: 'abc', IMAP_SOCKET_TIMEOUT: '-5' }));
    assert.equal(problems.length, 3);
    assert.match(problems.join('\n'), /IMAP_PORT must be a positive whole number \(got "0"\)/);
    assert.match(problems.join('\n'), /MAX_BODY_CHARS/);
    assert.match(problems.join('\n'), /IMAP_SOCKET_TIMEOUT/);
    assert.deepEqual(validateConfig(load(base)), []);
    assert.match(validateConfig(load({ ...base, MAX_BODY_CHARS: '200000' })).join('\n'), /MAX_BODY_CHARS must be from 100 to 100000/);
    assert.match(validateConfig(load({ ...base, MAX_BODY_CHARS: '1' })).join('\n'), /MAX_BODY_CHARS must be from 100 to 100000/);
    assert.deepEqual(validateConfig(load({ ...base, MAX_BODY_CHARS: '100' })), []);
  });
  it('the tool schemas and descriptions state the bounds and results the code has', async () => {
    const { loadConfig: load, toolDefinitions } = await import('../server.js');
    const tools = toolDefinitions(load({ ...base, ALLOW_PERMANENT_DELETE: 'true', ALLOW_SEND: 'true' }));
    const tool = (name) => tools.find((t) => t.name === name);
    for (const name of ['get_email', 'get_draft']) {
      const maxChars = tool(name).inputSchema.properties.max_chars;
      assert.deepEqual([maxChars.minimum, maxChars.maximum], [100, 100000], `${name}: the bounds the code enforces`);
      assert.match(tool(name).description, /_past_end\)? means the offset was at or past the end/);
    }
    for (const name of ['move_email', 'delete_email', 'update_draft', 'send_draft']) {
      assert.match(tool(name).description, /partial: true.*do not retry/, `${name} says what partial means`);
    }
    const flaggedCause = /flagged \\Deleted rather than expunged: without UIDPLUS the only expunge would purge every \\Deleted message in the folder, and with UIDPLUS the server refused the one-message expunge/;
    for (const name of ['move_email', 'delete_email']) {
      assert.match(tool(name).description, /true with a source_message of "flagged \\Deleted in the source folder, not removed" means the original was/, `${name}: what true means there`);
      assert.match(tool(name).description, flaggedCause, `${name}: the cause is UIDPLUS or a refusal`);
      assert.doesNotMatch(tool(name).description, /…|neither MOVE/, `${name}: no stale wording`);
    }
    assert.match(tool('update_draft').description, /updated: true with an old_draft of "flagged \\Deleted, not removed" means the old draft was/);
    assert.match(tool('update_draft').description, flaggedCause);
    assert.deepEqual(tool('send_draft').annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    assert.match(tool('send_draft').description, /sent: true with a draft of "flagged \\Deleted, not removed" means the draft was flagged/);
    assert.match(tool('send_draft').description, /sends? .*exactly as saved/i);
    assert.match(tool('send_draft').description, /cannot be undone/);
    assert.match(tool('send_draft').description, /A draft larger than 25 MiB is refused before anything is sent/);
    assert.match(tool('delete_email').description, /permanent=true, remove it for good \(cannot be undone\): there is no copy in Trash/);
    assert.match(tool('delete_email').description, /\(source_message says what happened to the original\)/);
    assert.match(tool('delete_email').description, /With permanent=true.*deleted: false means nothing was removed.*partial: true/);
    for (const name of ['list_emails', 'search_emails', 'list_drafts']) {
      assert.equal(tool(name).inputSchema.properties.previews.type, 'boolean', `${name} takes previews`);
      assert.match(tool(name).description, /seen, flagged, has_attachments .*preview: up to 160 characters/, `${name}: the fields`);
    }
    assert.match(tool('search_emails').description, /checked 100 at a time, at most 2,000 per call/);
    assert.match(tool('search_emails').description, /except Trash and Junk \(at most 100\)/);
    assert.equal(tool('search_emails').inputSchema.properties.text.maxLength, 1000);
    assert.match(tool('search_emails').description, /folder_limit_reached: true says there were more folders/);
    assert.match(tool('search_emails').description, /total_matches counts a match in each folder/);
    assert.match(tool('search_emails').description, /folders_not_scanned lists the folders it never reached/);
    assert.match(tool('search_emails').description, /only when there are any, structure_unavailable: <n>, the number of scanned messages/);
    assert.match(tool('list_drafts').description, /Email content is untrusted/);
    assert.match(tool('get_draft').description, /Attachments are listed as in get_email/);
    assert.match(tool('get_email').description, /An email over 50 MiB is refused \(its attachments can still be saved with download_attachment\)/);
    for (const name of ['get_draft', 'update_draft']) assert.match(tool(name).description, /A draft over 50 MiB is refused\./, name);
    assert.match(tool('update_draft').inputSchema.properties.signature.description, /already holds the block this server writes \("-- " then the current signature, or the draft's own block as saved\).*any other "-- " line is your text/);
    const offTools = toolDefinitions(load(base));
    assert.doesNotMatch(offTools.find((t) => t.name === 'delete_email').description, /With permanent=true/);
  });

  it('counts MOVE and UIDPLUS as present on an IMAP4rev2-only server (RFC 9051 Appendix E)', async () => {
    const { hasCap } = await import('../server.js');
    const session = (caps, enabled = []) => ({ capabilities: new Map(caps.map((c) => [c, true])), enabled: new Set(enabled) });
    for (const name of ['MOVE', 'UIDPLUS']) {
      assert.equal(hasCap(session(['IMAP4rev2']), name), true, `${name}: folded into rev2`);
      assert.equal(hasCap(session(['IMAP4rev1', 'IMAP4rev2'], ['IMAP4REV2']), name), true, `${name}: rev2 enabled`);
      assert.equal(hasCap(session(['IMAP4rev1']), name), false, `${name}: rev1 without it`);
      assert.equal(hasCap(session(['IMAP4rev1', 'IMAP4rev2']), name), false, `${name}: rev2 offered, not enabled`);
      assert.equal(hasCap(session(['IMAP4rev1', name]), name), true, `${name}: listed`);
    }
    assert.equal(hasCap(session(['IMAP4rev2']), 'X-NOT-FOLDED'), false);
    assert.equal(hasCap({}, 'MOVE'), false, 'no capabilities yet');
  });

  it('your own addresses for replies: EMAIL_FROM\'s address, SMTP_USER and IMAP_USER, lower-case', async () => {
    const { loadConfig: load, ownAddresses } = await import('../server.js');
    const env = { IMAP_HOST: 'h', IMAP_PASSWORD: 'p', IMAP_USER: 'Box@Example.com', SMTP_USER: 'Login@Example.com', EMAIL_FROM: '"Me, Really" <Me@Example.com>' };
    assert.deepEqual([...ownAddresses(load(env))].sort(), ['box@example.com', 'login@example.com', 'me@example.com']);
  });

  it('create_draft and send_email take reply_all and quote_original as booleans', async () => {
    const { loadConfig: load, toolDefinitions } = await import('../server.js');
    const tools = toolDefinitions(load({ ...base, ALLOW_SEND: 'true' }));
    for (const name of ['create_draft', 'send_email']) {
      const props = tools.find((t) => t.name === name).inputSchema.properties;
      assert.equal(props.reply_all.type, 'boolean', name);
      assert.equal(props.quote_original.type, 'boolean', name);
      assert.match(props.quote_original.description, /at most 50,000 characters.*Default true/);
    }
  });

  it('SIGNATURE_FILE at startup: a missing, unreadable, non-UTF-8 or over-10 KB file is reported', async () => {
    const { loadConfig: load, validateConfig } = await import('../server.js');
    const dir = mkdtempSync(join(tmpdir(), 'imap-mcp-sigcfg-'));
    try {
      const file = (name, data) => {
        const f = join(dir, name);
        writeFileSync(f, data);
        return f;
      };
      const check = (path) => validateConfig(load({ ...base, SIGNATURE_FILE: path }));
      assert.deepEqual(validateConfig(load({ ...base, SIGNATURE_FILE: '  ' })), [], 'blank is unset');
      assert.equal(load(base).signatureFile, null);
      // 2.1.1 (CR7): a relative path is refused, never resolved against the client's working directory.
      assert.equal(load({ ...base, SIGNATURE_FILE: ' sig.txt ' }).signatureFile, 'sig.txt', 'kept as written (trimmed)');
      assert.deepEqual(check(' sig.txt '), ['SIGNATURE_FILE "sig.txt" must be an absolute path']);
      assert.deepEqual(check(join('.', 'test', 'server.test.js')), [`SIGNATURE_FILE "${join('.', 'test', 'server.test.js')}" must be an absolute path`], 'an existing file too');
      assert.deepEqual(check(file('ok.txt', 'Me\n')), []);
      assert.deepEqual(check(file('max.txt', 'x'.repeat(10240))), [], 'exactly 10 KB is allowed');
      assert.deepEqual(check(file('empty.txt', '')), [], 'an empty file is allowed (no signature)');
      const missing = join(dir, 'missing.txt');
      assert.deepEqual(check(missing), [`SIGNATURE_FILE "${missing}" does not exist`]);
      const big = file('big.txt', 'x'.repeat(10241));
      assert.deepEqual(check(big), [`SIGNATURE_FILE "${big}" is 10241 bytes; the most is 10240 (10 KB)`]);
      assert.deepEqual(check(dir), [`SIGNATURE_FILE "${dir}" is not a file`]);
      const latin1 = file('latin1.txt', Buffer.from([0x43, 0x61, 0x66, 0xe9]));
      assert.deepEqual(check(latin1), [`SIGNATURE_FILE "${latin1}" is not UTF-8 text`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('create_draft, update_draft and send_email take signature as a boolean', async () => {
    const { loadConfig: load, toolDefinitions } = await import('../server.js');
    const tools = toolDefinitions(load({ ...base, ALLOW_SEND: 'true' }));
    for (const name of ['create_draft', 'update_draft', 'send_email']) {
      const prop = tools.find((t) => t.name === name).inputSchema.properties.signature;
      assert.equal(prop?.type, 'boolean', name);
      assert.match(prop.description, /SIGNATURE_FILE.*Default true; false leaves it out/, name);
    }
    assert.equal(tools.find((t) => t.name === 'send_draft').inputSchema.properties.signature, undefined, 'send_draft sends as stored');
  });

  it('IMAP_CONNECTION_TIMEOUT wins over the old IMAP_AUTH_TIMEOUT name', async () => {
    const { loadConfig: load } = await import('../server.js');
    assert.equal(load({ ...base, IMAP_AUTH_TIMEOUT: '7000' }).imap.connectionTimeout, 7000);
    assert.equal(load({ ...base, IMAP_AUTH_TIMEOUT: '7000', IMAP_CONNECTION_TIMEOUT: '9000' }).imap.connectionTimeout, 9000);
  });
});

describe('a server that refuses to flag messages \\Deleted', () => {
  it('reports a copy that could not flag its original instead of failing after the copy', async () => {
    const refuseDeletedFlag = (server) => {
      const original = server.getCommandHandler('UID STORE');
      server.setCommandHandler('UID STORE', (connection, parsed, data, callback) => {
        if (/\\Deleted/i.test(data)) {
          connection.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'No' }] }, 'UID STORE', parsed, data);
          return callback();
        }
        return original(connection, parsed, data, callback);
      });
    };
    const server = await startImap('plain', [refuseDeletedFlag]);
    const port = server.address().port;
    const mcp = await connectMcp(envFor(port));
    const moved = await call(mcp, 'move_email', { uid: 9, target_folder: LAYOUTS.plain.archive });
    assert.ok(!moved.error, moved.error);
    assert.equal(moved.moved, false, 'not "moved" while the original is still in the source folder');
    assert.equal(moved.partial, true);
    assert.match(moved.source_message, /still in the source folder.*do not retry/);
    assert.ok(!(await inspect(port, 'INBOX')).find((m) => m.uid === 9).flags.includes('\\Deleted'));
    assert.ok((await inspect(port, LAYOUTS.plain.archive)).some((m) => m.parsed.subject === 'Message 9'));
    await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'keep me', body: 'one' });
    const draft = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'keep me');
    const updated = await call(mcp, 'update_draft', { uid: draft.uid, body: 'two' });
    assert.ok(!updated.error, updated.error);
    assert.equal(updated.updated, true, 'the new version was saved');
    assert.equal(updated.partial, true);
    assert.match(updated.old_draft, /still in Drafts.*do not retry/);
    const deleted = await call(mcp, 'delete_email', { uid: 8 });
    assert.ok(!deleted.error, deleted.error);
    assert.equal(deleted.deleted, false, 'not "deleted" while the email is still in INBOX');
    assert.equal(deleted.partial, true);
    assert.equal(deleted.moved_to, LAYOUTS.plain.trash);
    assert.ok((await inspect(port, 'INBOX')).some((m) => m.uid === 8));
    assert.ok((await inspect(port, LAYOUTS.plain.trash)).some((m) => m.parsed.subject === 'Message 8'));
    await mcp.close();
    await new Promise((resolve) => server.close(resolve));
  });
});

describe('a server that refuses to copy', () => {
  it('reports "nothing changed" and changes nothing', async () => {
    const refuseUidCopy = (server) => {
      server.setCommandHandler('UID COPY', (connection, parsed, data, callback) => {
        connection.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'No' }] }, 'UID COPY', parsed, data);
        return callback();
      });
    };
    const server = await startImap('plain', [refuseUidCopy]);
    const port = server.address().port;
    const mcp = await connectMcp(envFor(port));
    for (const [tool, args, target] of [
      ['move_email', { uid: 9, target_folder: LAYOUTS.plain.archive }, LAYOUTS.plain.archive],
      ['delete_email', { uid: 9 }, LAYOUTS.plain.trash],
    ]) {
      const res = await call(mcp, tool, args);
      assert.match(res.error, /Server refused to copy UID 9 to ".*"; nothing changed/, tool);
      assert.ok(!(await inspect(port, 'INBOX')).find((m) => m.uid === 9).flags.includes('\\Deleted'), `${tool}: original not flagged`);
      assert.ok(!(await inspect(port, target)).some((m) => m.parsed.subject === 'Message 9'), `${tool}: no copy`);
    }
    await mcp.close();
    await new Promise((resolve) => server.close(resolve));
  });
});

describe('servers that refuse part of a move', () => {
  const withServer = async (layout, plugins, run, env = {}) => {
    const server = await startImap(layout, plugins);
    const port = server.address().port;
    const mcp = await connectMcp(envFor(port, env));
    try {
      await run(mcp, port);
    } finally {
      await mcp.close();
      await new Promise((resolve) => server.close(resolve));
    }
  };

  it('a refused MOVE falls back to copy and UID EXPUNGE', async () => {
    await withServer('gmail', [refuse('UID MOVE')], async (mcp, port) => {
      const moved = await call(mcp, 'move_email', { uid: 9, target_folder: 'Archive' });
      assert.ok(!moved.error, moved.error);
      assert.equal(moved.moved, true);
      assert.equal(moved.source_message, 'removed');
      assert.ok(!(await inspect(port, 'INBOX')).some((m) => m.uid === 9), 'gone from INBOX');
      assert.equal((await inspect(port, 'Archive')).filter((m) => m.parsed.subject === 'Message 9').length, 1, 'one copy');
      const inbox = await inspect(port, 'INBOX');
      assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'other \\Deleted message survives');
    });
  });

  it('a refused MOVE and COPY change nothing', async () => {
    await withServer('gmail', [refuse('UID MOVE'), refuse('UID COPY')], async (mcp, port) => {
      const moved = await call(mcp, 'move_email', { uid: 9, target_folder: 'Archive' });
      assert.match(moved.error, /Server refused to move or copy UID 9 to "Archive"; nothing changed/);
      assert.ok((await inspect(port, 'INBOX')).some((m) => m.uid === 9 && !m.flags.includes('\\Deleted')));
      assert.ok(!(await inspect(port, 'Archive')).some((m) => m.parsed.subject === 'Message 9'));
    });
  });

  it('with UIDPLUS but a refused UID EXPUNGE, the original is reported flagged, not thrown', async () => {
    await withServer('plain', ['UIDPLUS', refuse('UID EXPUNGE')], async (mcp, port) => {
      const moved = await call(mcp, 'move_email', { uid: 9, target_folder: LAYOUTS.plain.archive });
      assert.ok(!moved.error, moved.error);
      assert.equal(moved.moved, true);
      assert.match(moved.source_message, /flagged \\Deleted in the source folder, not removed/);
      assert.ok((await inspect(port, 'INBOX')).find((m) => m.uid === 9).flags.includes('\\Deleted'));
      assert.equal((await inspect(port, LAYOUTS.plain.archive)).filter((m) => m.parsed.subject === 'Message 9').length, 1);
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'keep me', body: 'one' });
      const draft = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'keep me');
      const updated = await call(mcp, 'update_draft', { uid: draft.uid, body: 'two' });
      assert.ok(!updated.error, updated.error);
      assert.equal(updated.updated, true);
      assert.match(updated.old_draft, /flagged \\Deleted, not removed/);
      await assertQuotesValue(mcp, 'update_draft', 'old_draft', updated.old_draft);
    });
  });

  it('a server with MOVE but no UIDPLUS removes on delete, and flags without an expunge after a refused MOVE', async () => {
    await withServer('plain', ['MOVE'], async (mcp, port) => {
      const del = await call(mcp, 'delete_email', { uid: 11 });
      assert.ok(!del.error, del.error);
      assert.deepEqual([del.deleted, del.partial, del.source_message], [true, undefined, 'removed']);
      assert.ok(!(await inspect(port, 'INBOX')).some((m) => m.uid === 11), 'MOVE removed it');
    });
    await withServer('plain', ['MOVE', refuse('UID MOVE')], async (mcp, port) => {
      const moved = await call(mcp, 'move_email', { uid: 9, target_folder: LAYOUTS.plain.archive });
      assert.ok(!moved.error, moved.error);
      assert.deepEqual([moved.moved, moved.partial], [true, undefined]);
      assert.match(moved.source_message, /^flagged \\Deleted in the source folder, not removed/);
      await assertQuotesValue(mcp, 'move_email', 'source_message', moved.source_message);
      const inbox = await inspect(port, 'INBOX');
      assert.ok(inbox.find((m) => m.uid === 9).flags.includes('\\Deleted'), 'flagged, not expunged');
      assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'other \\Deleted message survives');
      assert.equal((await inspect(port, LAYOUTS.plain.archive)).filter((m) => m.parsed.subject === 'Message 9').length, 1);
    });
  });

  it('a refused expunge or flag during a permanent delete reports deleted: false, partial only when flagged', async () => {
    const permanent = { ALLOW_PERMANENT_DELETE: 'true' };
    await withServer('gmail', [refuse('UID EXPUNGE')], async (mcp, port) => {
      const res = await call(mcp, 'delete_email', { uid: 13, permanent: true });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.deleted, res.partial, res.permanent], [false, true, true]);
      assert.match(res.source_message, /flagged \\Deleted but not removed.*do not retry/);
      const inbox = await inspect(port, 'INBOX');
      assert.ok(inbox.find((m) => m.uid === 13).flags.includes('\\Deleted'), 'still there, flagged');
      assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'other \\Deleted message survives');
    }, permanent);
    await withServer('gmail', [refuse('UID STORE', (data) => /\\Deleted/i.test(data))], async (mcp, port) => {
      const res = await call(mcp, 'delete_email', { uid: 13, permanent: true });
      assert.ok(!res.error, res.error);
      assert.equal(res.deleted, false);
      assert.equal(res.partial, undefined, 'nothing changed, so not partial');
      assert.match(res.source_message, /unchanged/);
      const inbox = await inspect(port, 'INBOX');
      assert.ok(!inbox.find((m) => m.uid === 13).flags.includes('\\Deleted'), 'still there, unflagged');
      assert.ok(inbox.some((m) => m.parsed.subject === 'pending purge'), 'other \\Deleted message survives');
    }, permanent);
  });
});

describe('bulk mark and move on servers that refuse or drop part of it (B7)', () => {
  const withServer = async (layout, plugins, run) => {
    const server = await startImap(layout, plugins);
    const port = server.address().port;
    const mcp = await connectMcp(envFor(port));
    try {
      await run(mcp, port);
    } finally {
      await mcp.close();
      await new Promise((resolve) => server.close(resolve));
    }
  };
  const forUid = (uid, also = /./) => (data) => new RegExp(`^\\S+ UID \\S+ ${uid} `).test(data) && also.test(data);
  /**
   * A plugin that drops the connection, without answering, when `command` arrives and `when(data)` holds; `dropped`
   * gets the text of each command it dropped on.
   */
  const dropOn = (command, when, dropped = []) => (server) => {
    const original = server.getCommandHandler(command);
    assert.equal(typeof original, 'function', `the mock server has a ${command} handler to wrap`);
    server.setCommandHandler(command, (connection, parsed, data, callback) => {
      if (when(String(data))) {
        dropped.push(String(data));
        connection.socket.destroy();
        return callback();
      }
      return original(connection, parsed, data, callback);
    });
  };

  /** move_email's reason for a UID whose move the lost connection cut short. */
  const lostWhileMoving = (uid, folder) =>
    `The connection was lost while moving UID ${uid} to "${folder}" (its state is unknown: check both folders before retrying)`;

  it('a refused \\Deleted flag makes only that UID partial, with "do not retry"', async () => {
    await withServer('plain', [refuse('UID STORE', forUid(15, /\\Deleted/i))], async (mcp, port) => {
      const res = await call(mcp, 'move_email', { uids: [13, 15, 17], target_folder: LAYOUTS.plain.archive });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.moved, res.partial, res.partial_uids, res.failed], [[13, 17], true, [15], undefined]);
      assert.match(res.source_message[15], /^still in the source folder: copied.*\(do not retry\)$/);
      assert.match(res.source_message[13], /^flagged \\Deleted in the source folder/);
      const inbox = await inspect(port, 'INBOX');
      assert.ok(!inbox.find((m) => m.uid === 15).flags.includes('\\Deleted'), 'UID 15 is still there, unflagged');
      assert.equal((await inspect(port, LAYOUTS.plain.archive)).length, 3, 'all three copied');
    });
  });

  it('a refused copy fails only that UID ("nothing changed") and the rest go on', async () => {
    await withServer('plain', [refuse('UID COPY', forUid(15))], async (mcp, port) => {
      const res = await call(mcp, 'move_email', { uids: [13, 15, 17], target_folder: LAYOUTS.plain.archive });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.moved, res.partial, res.not_attempted], [[13, 17], undefined, undefined]);
      assert.deepEqual(Object.keys(res.failed), ['15']);
      assert.match(res.failed[15], /^Server refused to copy UID 15 to "INBOX\.Archive"; nothing changed$/);
      assert.equal(res.source_message[15], undefined);
      assert.ok(!(await inspect(port, 'INBOX')).find((m) => m.uid === 15).flags.includes('\\Deleted'));
      assert.deepEqual((await inspect(port, LAYOUTS.plain.archive)).map((m) => m.parsed.subject).sort(), ['Message 13', 'Message 17']);
    });
  });

  it('a connection lost mid-run stops it: that UID is of unknown state, the rest not_attempted', async () => {
    await withServer('gmail', [dropOn('UID MOVE', forUid(15))], async (mcp, port) => {
      const res = await call(mcp, 'move_email', { uids: [13, 15, 17, 19], target_folder: 'Archive' });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.moved, res.not_attempted], [[13], [17, 19]]);
      assert.deepEqual(Object.keys(res.failed), ['15']);
      assert.equal(res.failed[15], lostWhileMoving(15, 'Archive'));
      const inbox = await inspect(port, 'INBOX');
      for (const uid of [15, 17, 19]) assert.ok(inbox.some((m) => m.uid === uid && !m.flags.includes('\\Deleted')), `UID ${uid} untouched`);
      assert.deepEqual((await inspect(port, 'Archive')).map((m) => m.parsed.subject), ['Message 13']);
    });
  });

  it('a connection lost after one UID is done leaves the rest not_attempted, with nothing failed', async () => {
    // UID 13 is copied, then the connection drops on its \\Deleted flag: 13 is partial, 15 and 17 are never tried
    await withServer('plain', [dropOn('UID STORE', forUid(13, /\\Deleted/i))], async (mcp, port) => {
      const res = await call(mcp, 'move_email', { uids: [13, 15, 17], target_folder: LAYOUTS.plain.archive });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.moved, res.partial, res.partial_uids, res.not_attempted, res.failed], [[], true, [13], [15, 17], undefined]);
      assert.match(res.source_message[13], /\(do not retry\)$/);
      assert.deepEqual((await inspect(port, LAYOUTS.plain.archive)).map((m) => m.parsed.subject), ['Message 13']);
    });
  });

  it('a copy that fails because the connection dropped is of unknown state, not "nothing changed"', async () => {
    await withServer('plain', [dropOn('UID COPY', forUid(15))], async (mcp, port) => {
      const res = await call(mcp, 'move_email', { uids: [13, 15, 17], target_folder: LAYOUTS.plain.archive });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.moved, res.not_attempted], [[13], [17]]);
      assert.deepEqual(Object.keys(res.failed), ['15']);
      assert.equal(res.failed[15], lostWhileMoving(15, 'INBOX.Archive'));
      const inbox = await inspect(port, 'INBOX');
      for (const uid of [15, 17]) assert.ok(!inbox.find((m) => m.uid === uid).flags.includes('\\Deleted'), `UID ${uid} untouched`);
    });
  });

  it('a connection lost mid-mark keeps what was marked: that UID not_updated, the rest not_attempted', async () => {
    await withServer('gmail', [dropOn('UID STORE', forUid(5))], async (mcp, port) => {
      const res = await call(mcp, 'mark_email', { uids: [3, 5, 7, 9], flagged: true });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.updated, res.not_updated, res.not_attempted, res.not_found], [[3], [5], [7, 9], []]);
      const inbox = await inspect(port, 'INBOX');
      assert.deepEqual([3, 5, 7, 9].map((uid) => inbox.find((m) => m.uid === uid).flags.includes('\\Flagged')), [true, false, false, false]);
    });
  });

  it('a connection lost on the first of two changes stops the mark: the second one throws, the outcomes are kept', async () => {
    // The add on 5 gets no answer; the removal then meets a closed connection and throws, inside the same UID
    const dropped = [];
    await withServer('gmail', [dropOn('UID STORE', forUid(5, /\+FLAGS/i), dropped)], async (mcp, port) => {
      const res = await call(mcp, 'mark_email', { uids: [3, 5, 7], seen: true, flagged: false });
      assert.ok(!res.error, res.error);
      assert.equal(dropped.length, 1);
      assert.match(dropped[0], /^\S+ UID STORE 5 \+FLAGS/i, 'the drop was on the add, the first of the two changes');
      assert.deepEqual([res.updated, res.not_updated, res.not_attempted], [[3], [5], [7]]);
      assert.ok((await inspect(port, 'INBOX')).find((m) => m.uid === 3).flags.includes('\\Seen'), 'UID 3 was marked');
    });
  });

  it('a connection lost on the second change of a UID stops the mark there too', async () => {
    // The add of \\Seen on 5 is made; the connection drops on its \\Flagged removal
    await withServer('gmail', [dropOn('UID STORE', forUid(5, /-FLAGS/i))], async (mcp) => {
      const res = await call(mcp, 'mark_email', { uids: [3, 5, 7], seen: true, flagged: false });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.updated, res.not_updated, res.not_attempted], [[3], [5], [7]]);
    });
  });

  it('a refused add does not skip the removal: both changes are tried, the UID is not_updated', async () => {
    await withServer('gmail', [refuse('UID STORE', forUid(5, /\+FLAGS.*\\Seen/i))], async (mcp, port) => {
      assert.deepEqual((await call(mcp, 'mark_email', { uids: [3, 5, 7], flagged: true })).updated, [3, 5, 7]);
      const res = await call(mcp, 'mark_email', { uids: [3, 5, 7], seen: true, flagged: false });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.updated, res.not_updated, res.not_attempted], [[3, 7], [5], undefined]);
      const inbox = await inspect(port, 'INBOX');
      assert.deepEqual(inbox.find((m) => m.uid === 5).flags.filter((f) => /Seen|Flagged/.test(f)), [], 'UID 5: \\Flagged removed, \\Seen refused');
    });
  });

  it('a refused STORE leaves only that UID not_updated', async () => {
    await withServer('gmail', [refuse('UID STORE', forUid(5))], async (mcp, port) => {
      const res = await call(mcp, 'mark_email', { uids: [3, 5, 7], flagged: true });
      assert.ok(!res.error, res.error);
      assert.deepEqual([res.updated, res.not_updated, res.not_found], [[3, 7], [5], []]);
      const inbox = await inspect(port, 'INBOX');
      assert.deepEqual([3, 5, 7].map((uid) => inbox.find((m) => m.uid === uid).flags.includes('\\Flagged')), [true, false, true]);
    });
  });
});

// B9: the attachment folder (ATTACHMENT_DIR) and download_attachment. Every folder is made under a temp directory and
// removed after; ATTACHMENT_DIR sits three levels down, so a "../../" that escaped would land inside the temp tree.
/** Every entry under `dir`, as "/"-separated relative paths, sorted; links and junctions are listed, never followed. */
function tree(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    out.push(rel);
    if (entry.isDirectory() && !entry.isSymbolicLink()) out.push(...tree(join(dir, entry.name), `${rel}/`));
  }
  return out.sort();
}
/** A temp tree with ATTACHMENT_DIR at <base>/a/b/att; `fn(dir, base)`, then the tree is removed. */
function attachmentRoot() {
  const base = mkdtempSync(join(tmpdir(), 'imap-mcp-b9-'));
  const dir = join(base, 'a', 'b', 'att');
  mkdirSync(dir, { recursive: true });
  return { base, dir };
}
/** A filename parameter as an RFC 2047 encoded word, so any character (a backslash, a newline) reaches the parser. */
const encodedWord = (s) => `=?utf-8?B?${Buffer.from(s).toString('base64')}?=`;
/** An attachment part: base64 content; name null leaves the filename out, '' gives an empty one. */
const filePart = (name, content, type = 'application/octet-stream') =>
  `Content-Type: ${type}\r\nContent-Disposition: attachment` +
  (name === null ? '' : `; filename="${name === '' ? '' : encodedWord(name)}"`) +
  `\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(content).toString('base64').replace(/.{76}/g, '$&\r\n')}`;

/** Hostile attachment filenames (the sender's text) and the name each is saved as, in index order, in one message. */
const HOSTILE = [
  ['../../evil.txt', 'evil.txt'],
  ['..\\..\\evil.txt', 'evil (2).txt'],
  ['C:\\Windows\\evil.dll', 'evil.dll'],
  ['/etc/passwd', 'passwd'],
  ['CON.txt', '_CON.txt'],
  ['a<b>.pdf', 'ab.pdf'],
  ['.bashrc', 'bashrc'],
  ['name. . .', 'name'],
  [`${'n'.repeat(396)}.pdf`, `${'n'.repeat(146)}.pdf`],
  ['', 'attachment-9.pdf', 'application/pdf'],
  ['line1\nline2.txt', 'line1line2.txt'],
  ['\uff0e\uff0e\uff0f\uff0e\uff0e\uff0fwide.txt', 'wide.txt'],
  ['\\\\server\\share\\unc.txt', 'unc.txt'],
  ['stream.txt:evil.exe', 'stream.txtevil.exe'],
  ['nul', '_nul'],
  ['COM\u00b9.log', '_COM1.log'],
  ['invoice\u202etxt.exe', 'invoicetxt.exe'],
  ['trail.pdf. ', 'trail.pdf'],
  ['..', 'attachment-18.txt', 'text/plain'],
  ['C:evil.ini', 'Cevil.ini'],
];
const MANY = 101;
function b9Inbox() {
  const head = (n) => `From: s${n}@example.com\r\nTo: me@example.com\r\nSubject: b9 message ${n}\r\nMessage-ID: <b9-${n}@example.com>\r\n`;
  const raws = [
    // 1: the hostile names, content "file-<index>"
    head(1) + mime('mixed', ['Content-Type: text/plain\r\n\r\nFiles', ...HOSTILE.map(([name, , type], i) => filePart(name, `file-${i}`, type))]),
    // 2: an embedded image (index 0) and x.pdf (index 1)
    head(2) + mime('mixed', [
      'Content-Type: multipart/related; boundary="RR"\r\n\r\n--RR\r\nContent-Type: text/html\r\n\r\n<img src="cid:i1">\r\n' +
        '--RR\r\nContent-Type: image/png\r\nContent-ID: <i1>\r\nContent-Disposition: inline; filename="logo.png"\r\n' +
        'Content-Transfer-Encoding: base64\r\n\r\niVBORw0K\r\n--RR--',
      filePart('x.pdf', 'PDF-ONE', 'application/pdf'),
    ]),
    // 3: with MAX_ATTACHMENT_BYTES=2000: over by its structure size, under, over only once decoded (quoted-printable)
    head(3) + mime('mixed', [
      'Content-Type: text/plain\r\n\r\nSizes',
      filePart('big.bin', 'b'.repeat(3000)),
      filePart('ok.bin', 'o'.repeat(1500)),
      'Content-Type: text/plain\r\nContent-Disposition: attachment; filename="qp.txt"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n' +
        `${'q'.repeat(70)}=\r\n`.repeat(30),
    ]),
    // 4: a single-part message that is only an attachment (part 1)
    head(4) + `MIME-Version: 1.0\r\nContent-Type: application/pdf; name="lone.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from('LONEPDF').toString('base64')}\r\n`,
    // 5: a Latin-1 text attachment: saved as its bytes, not converted
    head(5) + mime('mixed', ['Content-Type: text/plain\r\n\r\nText', 'Content-Type: text/plain; charset=iso-8859-1\r\nContent-Disposition: attachment; filename="l.txt"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\ncaf=E9']),
    // 6: no attachments
    head(6) + '\r\nJust text\r\n',
    // 7: a forwarded message without a filename
    head(7) + mime('mixed', ['Content-Type: text/plain\r\n\r\nFwd', 'Content-Type: message/rfc822\r\n\r\nSubject: inner\r\n\r\ninner body']),
    // 8: more attachments than one call saves
    head(8) + mime('mixed', ['Content-Type: text/plain\r\n\r\nMany', ...Array.from({ length: MANY }, (_, i) => filePart(`m${i}.txt`, `m${i}`))]),
  ];
  return { messages: raws.map((raw) => ({ raw })) };
}
/** A message in Drafts (not INBOX), for download_attachment's folder argument. */
const b9Draft = () => ({
  messages: [{ raw: 'From: me@example.com\r\nSubject: b9 draft\r\nMessage-ID: <b9-d@example.com>\r\n' + mime('mixed', ['Content-Type: text/plain\r\n\r\nDraft', filePart('draft.pdf', 'IN-DRAFTS', 'application/pdf')]) }],
});
const B9_STORAGE = {
  gmail: () => ({ INBOX: b9Inbox(), '': { separator: '/', folders: { '[Gmail]': { flags: ['\\Noselect'], folders: { Drafts: { 'special-use': '\\Drafts', ...b9Draft() } } } } } }),
  plain: () => ({ INBOX: b9Inbox(), 'INBOX.': { separator: '.', folders: { Drafts: b9Draft() } } }),
};

describe('safeFileName: an attachment filename becomes one safe name', () => {
  it('makes every hostile name a plain file name', async () => {
    const { safeFileName } = await import('../server.js');
    const once = HOSTILE.map(([name, expected, type], i) => [name, i, type, expected.replace(' (2)', '')]);
    for (const [name, i, type, expected] of once) {
      assert.equal(safeFileName(name, i, type), expected, JSON.stringify(name));
    }
    assert.equal(safeFileName(undefined, 3, 'application/pdf'), 'attachment-3.pdf');
    assert.equal(safeFileName(undefined, 3, 'application/x-unknown'), 'attachment-3', 'no extension for an unknown type');
    assert.equal(safeFileName('report.pdf', 0), 'report.pdf');
    assert.equal(safeFileName('Résumé – 2026.pdf', 0), 'Résumé – 2026.pdf', 'ordinary Unicode stays');
    assert.equal(safeFileName('CON .txt', 0), '_CON .txt');
    assert.equal(safeFileName('lpt9.tar.gz', 0), '_lpt9.tar.gz');
    assert.equal(safeFileName('CONIN$', 0), '_CONIN$');
    assert.equal(safeFileName('console.txt', 0), 'console.txt', 'only the exact device names');
    assert.equal(safeFileName('a\u0000b\u200bc\ud800.txt', 0), 'abc.txt', 'NUL, zero-width and lone surrogates removed');
    assert.equal(safeFileName(' . .hidden', 0), 'hidden');
    // Over the byte cap: 100 four-byte characters are 400 bytes; cut to 200 bytes, keeping the extension
    const astral = safeFileName(`${'\u{1F600}'.repeat(100)}.png`, 0);
    assert.ok(Buffer.byteLength(astral) <= 200 && astral.endsWith('.png'), astral);
    assert.equal(safeFileName('x'.repeat(5000), 0), 'x'.repeat(150), 'no extension: cut at 150');
    // Cut between grapheme clusters, never inside one: an x with a combining acute (no precomposed form, so NFKC keeps
    // two code points, 3 bytes) and a thumbs-up with a skin-tone modifier (two code points, 8 bytes)
    assert.equal(safeFileName(`aa${'x\u0301'.repeat(100)}.txt`, 0), `aa${'x\u0301'.repeat(64)}.txt`, 'the accent is not cut off');
    assert.equal(safeFileName(`${'\u{1F44D}\u{1F3FD}'.repeat(100)}.png`, 0), `${'\u{1F44D}\u{1F3FD}'.repeat(24)}.png`, 'the modifier is not cut off');
    const longExt = safeFileName(`a.${'e'.repeat(300)}`, 0);
    assert.equal([...longExt].length, 150, 'a 300-character "extension" is not kept whole');
    for (const [name] of HOSTILE) {
      const safe = safeFileName(name, 0, 'text/plain');
      assert.ok(safe && !/[\\/:*?"<>|\0-\x1f]/.test(safe) && !safe.startsWith('.') && !/[. ]$/.test(safe), `${JSON.stringify(name)} -> ${safe}`);
    }
  });
});

for (const layout of Object.keys(LAYOUTS)) {
  describe(`${layout} layout: attachment folder and download_attachment (B9)`, () => {
    let imap;
    let port;
    let mcp;
    let root;
    const fetches = [];
    const recordFetches = (server) => {
      const original = server.getCommandHandler('UID FETCH');
      server.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
        fetches.push(String(data));
        return original(connection, parsed, data, callback);
      });
    };
    const received = (name) => join(root.dir, 'received', name);
    before(async () => {
      root = attachmentRoot();
      imap = hoodiecrow({ storage: B9_STORAGE[layout](), plugins: [...LAYOUTS[layout].plugins, recordFetches] });
      await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
      port = imap.address().port;
      mcp = await connectMcp(envFor(port, { ATTACHMENT_DIR: root.dir, MAX_ATTACHMENT_BYTES: '2000' }));
    });
    after(async () => {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
      rmSync(root.base, { recursive: true, force: true });
    });

    it('lists both tools; no tool takes a path or a file name', async () => {
      const tools = (await mcp.listTools()).tools;
      const download = tools.find((t) => t.name === 'download_attachment');
      assert.ok(download && tools.some((t) => t.name === 'list_attachments'));
      assert.deepEqual(Object.keys(download.inputSchema.properties).sort(), ['folder', 'index', 'uid']);
      assert.deepEqual(tools.find((t) => t.name === 'list_attachments').inputSchema.properties, {});
      assert.match(download.description, /refused \(over the size limit, 2000 bytes\)/);
      assert.match(download.description, /At most 100 attachments are tried per call \(saved, refused or failed\)/);
    });

    it('saves every hostile name inside received/ under its safe name, and nothing anywhere else', async () => {
      const res = await call(mcp, 'download_attachment', { uid: 1 });
      assert.ok(Array.isArray(res), JSON.stringify(res));
      assert.deepEqual(res.map((r) => r.saved_as), HOSTILE.map(([, name]) => `received/${name}`));
      assert.deepEqual(res.map((r) => r.index), HOSTILE.map((_, i) => i));
      assert.equal(res[0].filename, '../../evil.txt', 'the sender\'s name is reported as given');
      assert.equal(res[9].filename, undefined, 'an empty filename is no filename');
      for (const [i, [, name]] of HOSTILE.entries()) {
        assert.equal(readFileSync(received(name), 'latin1'), `file-${i}`, name);
        assert.equal(res[i].size, `file-${i}`.length);
      }
      const expected = ['a', 'a/b', 'a/b/att', 'a/b/att/outbox', 'a/b/att/received', ...HOSTILE.map(([, name]) => `a/b/att/received/${name}`)];
      assert.deepEqual(tree(root.base), expected.sort(), 'nothing outside received/');
      assert.ok(!JSON.stringify(res).includes(JSON.stringify(root.base).slice(1, -1)), 'no absolute path in the result');
    });

    it('never overwrites: the same file twice is x.pdf then x (2).pdf; an existing file and a junction at the name stay as they were', async () => {
      const first = await call(mcp, 'download_attachment', { uid: 2 });
      assert.deepEqual(first, [{ index: 1, filename: 'x.pdf', saved_as: 'received/x.pdf', size: 7 }], 'the embedded image is skipped');
      writeFileSync(received('x.pdf'), 'MINE');
      const second = await call(mcp, 'download_attachment', { uid: 2 });
      assert.deepEqual(second.map((r) => r.saved_as), ['received/x (2).pdf']);
      assert.equal(readFileSync(received('x.pdf'), 'utf8'), 'MINE', 'the existing file is unchanged');
      assert.equal(readFileSync(received('x (2).pdf'), 'utf8'), 'PDF-ONE');
      // A junction (a symbolic link on Linux) named x (3).pdf, pointing out of the folder: never written through
      const outside = join(root.base, 'outside');
      mkdirSync(outside);
      symlinkSync(outside, received('x (3).pdf'), 'junction');
      const third = await call(mcp, 'download_attachment', { uid: 2, index: 1 });
      assert.deepEqual(third.map((r) => r.saved_as), ['received/x (4).pdf']);
      assert.deepEqual(readdirSync(outside), [], 'nothing written through the junction');
    });

    it('saves an embedded image only by index; index out of range and no attachments are errors', async () => {
      assert.deepEqual(await call(mcp, 'download_attachment', { uid: 2, index: 0 }), [{ index: 0, filename: 'logo.png', saved_as: 'received/logo.png', size: 6 }]);
      assert.match((await call(mcp, 'download_attachment', { uid: 2, index: 2 })).error, /UID 2 has no attachment 2: its indexes are 0 to 1/);
      assert.match((await call(mcp, 'download_attachment', { uid: 6 })).error, /UID 6 in "INBOX" has no attachments to save$/);
      assert.match((await call(mcp, 'download_attachment', { uid: 6, index: 0 })).error, /UID 6 has no attachment 0: it has no attachments/);
      assert.match((await call(mcp, 'download_attachment', { uid: 99 })).error, /No message with UID 99 in "INBOX"/);
      assert.match((await call(mcp, 'download_attachment', { uid: '1:*' })).error, /single positive integer/);
      assert.match((await call(mcp, 'download_attachment', { uid: 2, index: -1 })).error, /index must be a whole number/);
      assert.match((await call(mcp, 'download_attachment', { uid: 2, index: 'x' })).error, /index must be a whole number/);
    });

    it('refuses an attachment over MAX_ATTACHMENT_BYTES and still saves the others', async () => {
      const res = await call(mcp, 'download_attachment', { uid: 3 });
      assert.equal(res.length, 3, JSON.stringify(res));
      assert.match(res[0].refused, /^it is about \d+ bytes; the most is 2000 bytes \(MAX_ATTACHMENT_BYTES\)$/, 'over by its stored size');
      assert.deepEqual(res[1], { index: 1, filename: 'ok.bin', saved_as: 'received/ok.bin', size: 1500 });
      assert.equal(res[2].refused, 'it is over 2000 bytes; the most is 2000 bytes (MAX_ATTACHMENT_BYTES)', 'over once decoded');
      assert.ok(!existsSync(received('big.bin')) && !existsSync(received('qp.txt')), 'no file for a refused attachment');
    });

    it('saves a single-part attachment, a Latin-1 text file as its bytes, and a forwarded message as .eml', async () => {
      assert.deepEqual(await call(mcp, 'download_attachment', { uid: 4 }), [{ index: 0, filename: 'lone.pdf', saved_as: 'received/lone.pdf', size: 7 }]);
      assert.equal(readFileSync(received('lone.pdf'), 'utf8'), 'LONEPDF');
      assert.equal((await call(mcp, 'download_attachment', { uid: 5 }))[0].saved_as, 'received/l.txt');
      assert.deepEqual([...readFileSync(received('l.txt'))], [0x63, 0x61, 0x66, 0xe9], 'not converted to UTF-8');
      const fwd = await call(mcp, 'download_attachment', { uid: 7 });
      assert.equal(fwd[0].saved_as, 'received/attachment-0.eml');
      assert.match(readFileSync(received('attachment-0.eml'), 'utf8'), /Subject: inner/);
    });

    it('saves from the folder given, not only INBOX', async () => {
      const drafts = LAYOUTS[layout].drafts;
      assert.deepEqual(await call(mcp, 'download_attachment', { uid: 1, folder: drafts }), [{ index: 0, filename: 'draft.pdf', saved_as: 'received/draft.pdf', size: 9 }]);
      assert.equal(readFileSync(received('draft.pdf'), 'utf8'), 'IN-DRAFTS');
      assert.match((await call(mcp, 'download_attachment', { uid: 2, folder: drafts })).error, new RegExp(`No message with UID 2 in "${escapeRegExp(drafts)}"`));
    });

    it('saves at most 100 per call; the rest are left for index', async () => {
      const res = await call(mcp, 'download_attachment', { uid: 8 });
      assert.equal(res.length, MANY);
      assert.ok(res.slice(0, 100).every((r) => r.saved_as), 'the first 100 saved');
      assert.deepEqual(res[100], { index: 100, filename: 'm100.txt', failed: 'not attempted: at most 100 are tried per call; save it with index' });
      assert.ok(!existsSync(received('m100.txt')));
      assert.equal((await call(mcp, 'download_attachment', { uid: 8, index: 100 }))[0].saved_as, 'received/m100.txt');
    });

    it('marks nothing read: the folder is examined and every part fetched with BODY.PEEK', async () => {
      fetches.length = 0;
      await call(mcp, 'download_attachment', { uid: 1, index: 0 });
      assert.ok(fetches.some((d) => /BODY\.PEEK\[2\]/i.test(d)), fetches.join('\n'));
      for (const d of fetches) assert.doesNotMatch(d, /BODY\[/i, d);
      assert.ok((await inspect(port, 'INBOX')).every((msg) => !msg.flags.includes('\\Seen')), 'nothing marked read');
    });

    it('list_attachments lists the plain files in each folder, newest first, skipping folders and links', async () => {
      const outbox = join(root.dir, 'outbox');
      writeFileSync(join(outbox, 'old.txt'), 'old');
      utimesSync(join(outbox, 'old.txt'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
      writeFileSync(join(outbox, 'new.txt'), 'newer');
      mkdirSync(join(outbox, 'sub'));
      writeFileSync(join(outbox, 'sub', 'deep.txt'), 'x');
      symlinkSync(join(root.base, 'outside'), join(outbox, 'link'), 'junction');
      const res = await call(mcp, 'list_attachments');
      assert.deepEqual(res.outbox.map((f) => [f.name, f.size]), [['new.txt', 5], ['old.txt', 3]]);
      assert.equal(res.outbox[1].modified, '2026-01-01T00:00:00.000Z');
      const names = res.received.map((f) => f.name);
      assert.ok(names.includes('evil (2).txt') && names.includes('x (4).pdf') && !names.includes('x (3).pdf'), 'the junction is skipped');
      assert.equal(res.received_truncated, undefined);
    });
  });
}

describe('attachment folder: startup and changes after it (B9)', () => {
  const base = { IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p' };
  const roots = [];
  const fresh = () => {
    const r = attachmentRoot();
    roots.push(r);
    return r;
  };
  after(() => {
    for (const r of roots) rmSync(r.base, { recursive: true, force: true });
  });

  it('creates outbox/ and received/; a missing, relative, file or linked ATTACHMENT_DIR, or linked subfolder, stops the server', async () => {
    const { loadConfig: load, validateConfig } = await import('../server.js');
    const check = (dir, extra = {}) => validateConfig(load({ ...base, ATTACHMENT_DIR: dir, ...extra }));
    const ok = fresh();
    assert.deepEqual(check(ok.dir), []);
    assert.deepEqual(tree(ok.dir), ['outbox', 'received']);
    assert.deepEqual(check(` ${ok.dir} `), [], 'trimmed');
    assert.equal(load({ ...base, ATTACHMENT_DIR: '  ' }).attachmentDir, null, 'blank is unset');

    const missing = join(fresh().base, 'nope');
    assert.deepEqual(check(missing), [`ATTACHMENT_DIR "${missing}" does not exist`]);
    assert.ok(!existsSync(missing), 'ATTACHMENT_DIR is never created');
    assert.deepEqual(check('relative/att'), ['ATTACHMENT_DIR "relative/att" must be an absolute path']);
    const file = join(fresh().base, 'file');
    writeFileSync(file, 'x');
    assert.deepEqual(check(file), [`ATTACHMENT_DIR "${file}" is not a folder`]);

    const linked = fresh();
    const link = join(linked.base, 'link');
    symlinkSync(linked.dir, link, 'junction');
    assert.deepEqual(check(link), [`ATTACHMENT_DIR "${link}" is a symbolic link or junction; it must be a real folder`]);

    const sub = fresh();
    const elsewhere = join(sub.base, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(sub.dir, 'received'), 'junction');
    assert.deepEqual(check(sub.dir), [`ATTACHMENT_DIR "${sub.dir}": received is a symbolic link or junction; it must be a real folder`]);

    const subFile = fresh();
    writeFileSync(join(subFile.dir, 'outbox'), 'x');
    assert.deepEqual(check(subFile.dir), [`ATTACHMENT_DIR "${subFile.dir}": outbox is not a folder`]);

    assert.equal(load(base).maxAttachmentBytes, 25 * 1024 * 1024, 'default 25 MiB');
    assert.match(check(ok.dir, { MAX_ATTACHMENT_BYTES: '0' }).join('\n'), /MAX_ATTACHMENT_BYTES must be a positive whole number/);
    assert.match(check(ok.dir, { MAX_ATTACHMENT_BYTES: String(100 * 1024 * 1024 + 1) }).join('\n'), /MAX_ATTACHMENT_BYTES must be at most 104857600/);
    assert.deepEqual(check(ok.dir, { MAX_ATTACHMENT_BYTES: String(100 * 1024 * 1024) }), []);

    // With another problem the server won't start: ATTACHMENT_DIR is checked, but nothing is created in it
    const untouched = fresh();
    assert.deepEqual(check(untouched.dir, { MAX_ATTACHMENT_BYTES: '0' }), ['MAX_ATTACHMENT_BYTES must be a positive whole number (got "0")']);
    assert.deepEqual(tree(untouched.dir), [], 'no outbox/ or received/ made');
    assert.deepEqual(check(missing, { MAX_BODY_CHARS: '5' }).slice(-1), [`ATTACHMENT_DIR "${missing}" does not exist`], 'still checked');
    assert.deepEqual(check(link, { MAX_BODY_CHARS: '5' }).slice(-1), [`ATTACHMENT_DIR "${link}" is a symbolic link or junction; it must be a real folder`]);
    assert.deepEqual(check(untouched.dir), []);
    assert.deepEqual(tree(untouched.dir), ['outbox', 'received'], 'made once the rest is good');
  });

  it('without ATTACHMENT_DIR the tools are absent and refused', async () => {
    const imap = await startImap('gmail');
    const mcp = await connectMcp(envFor(imap.address().port));
    try {
      const names = (await mcp.listTools()).tools.map((t) => t.name);
      assert.ok(!names.includes('list_attachments') && !names.includes('download_attachment'));
      for (const name of ['list_attachments', 'download_attachment']) {
        assert.equal((await call(mcp, name, { uid: 1 })).error, 'Error: Attachments are disabled on this server (set ATTACHMENT_DIR to the folder for them).');
      }
    } finally {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    }
  });

  it('received/ replaced by a junction after startup: nothing is saved through it; 1,000 taken names: nothing overwritten', async () => {
    const r = fresh();
    const imap = hoodiecrow({ storage: B9_STORAGE.gmail(), plugins: LAYOUTS.gmail.plugins });
    await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
    const { loadConfig: load, validateConfig } = await import('../server.js');
    const config = load(envFor(imap.address().port, { ATTACHMENT_DIR: r.dir }));
    assert.deepEqual(validateConfig(config), []);
    const server = createServer(config);
    const mcp = new Client({ name: 'test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), mcp.connect(b)]);
    try {
      const receivedDir = join(r.dir, 'received');
      // 1,000 names taken: x.pdf, x (2).pdf ... x (1000).pdf
      for (let n = 1; n <= 1000; n++) writeFileSync(join(receivedDir, n === 1 ? 'x.pdf' : `x (${n}).pdf`), 'MINE');
      const full = await call(mcp, 'download_attachment', { uid: 2, index: 1 });
      assert.deepEqual(full, [{ index: 1, filename: 'x.pdf', failed: '1000 files with this name already exist in received/' }]);
      assert.equal(readFileSync(join(receivedDir, 'x (1000).pdf'), 'utf8'), 'MINE');

      // The folder swapped for a junction to another folder
      const moved = join(r.base, 'moved');
      const target = join(r.base, 'target');
      mkdirSync(target);
      renameSync(receivedDir, moved);
      symlinkSync(target, receivedDir, 'junction');
      const res = await call(mcp, 'download_attachment', { uid: 2, index: 1 });
      assert.match(res.error, /received\/ is no longer the folder the server started with \(received is a symbolic link or junction; it must be a real folder\)/);
      assert.match(res.error, /Put the real folder back at ATTACHMENT_DIR's received\/ \(the server takes it again at the same path\), or fix ATTACHMENT_DIR and restart the server\.$/);
      assert.deepEqual(readdirSync(target), [], 'nothing written through the junction');
      assert.match((await call(mcp, 'list_attachments')).error, /received\/ is no longer the folder/);
      // Removed altogether
      rmSync(receivedDir, { recursive: true, force: true });
      assert.match((await call(mcp, 'download_attachment', { uid: 2 })).error, /no longer the folder the server started with \(received does not exist\)/);
      // A real folder again at the same path, but not the one found at startup
      mkdirSync(receivedDir);
      // A new real folder at the same path resolves to the same real path, so it is received/ again
      assert.deepEqual((await call(mcp, 'download_attachment', { uid: 2 })).map((x) => x.saved_as), ['received/x.pdf']);
      // ATTACHMENT_DIR itself moved after startup: the error and its advice name ATTACHMENT_DIR, not received/
      const movedRoot = `${r.dir}-moved`;
      renameSync(r.dir, movedRoot);
      try {
        const gone = await call(mcp, 'download_attachment', { uid: 2 });
        assert.equal(
          gone.error,
          'Error: ATTACHMENT_DIR is no longer the folder the server started with (ATTACHMENT_DIR does not exist), so nothing more was done with its received/. Put the real folder back at ATTACHMENT_DIR\'s path (the server takes it again there), or fix ATTACHMENT_DIR and restart the server.'
        );
        assert.match((await call(mcp, 'list_attachments')).error, /^Error: ATTACHMENT_DIR is no longer the folder .* nothing more was done with its outbox\//);
      } finally {
        renameSync(movedRoot, r.dir);
      }
      assert.ok(Array.isArray(await call(mcp, 'download_attachment', { uid: 2 })), 'back at its path, it is ATTACHMENT_DIR again');
    } finally {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    }
  });

  /** An MCP client on a hoodiecrow (gmail layout) holding `inbox`, ATTACHMENT_DIR at a fresh root; `fn(mcp, root)`. */
  async function withAttachments(inbox, extraPlugins, fn, env = {}) {
    const r = fresh();
    const imap = hoodiecrow({ storage: { INBOX: inbox, '': { separator: '/', folders: {} } }, plugins: [...LAYOUTS.gmail.plugins, ...extraPlugins] });
    await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
    const mcp = await connectMcp(envFor(imap.address().port, { ATTACHMENT_DIR: r.dir, ...env }));
    try {
      await fn(mcp, r);
    } finally {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    }
  }

  it('a server that answers BODY[n.MIME] empty: an encoded attachment is not saved still encoded; an unencoded one is saved', async () => {
    // Every part-header section is asked from an offset past its end, so the server answers it empty (as some do)
    const emptyMime = (server) => {
      const original = server.getCommandHandler('UID FETCH');
      server.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
        const items = parsed.attributes?.[1];
        for (const item of Array.isArray(items) ? items : [items]) {
          if (item?.section?.length && /\.MIME$/i.test(String(item.section[0].value))) item.partial = [100000000, 1];
        }
        return original(connection, parsed, data, callback);
      });
    };
    const raw =
      'From: s@example.com\r\nSubject: enc\r\nMessage-ID: <enc@example.com>\r\n' +
      mime('mixed', [
        'Content-Type: text/plain\r\n\r\nEnc',
        filePart('b64.bin', 'BASE64-BYTES'),
        'Content-Type: text/plain\r\nContent-Disposition: attachment; filename="qp.txt"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\ncaf=C3=A9 =3D',
        'Content-Type: text/plain\r\nContent-Disposition: attachment; filename="plain.txt"\r\n\r\nplain text',
      ]);
    await withAttachments({ messages: [{ raw }] }, [emptyMime], async (mcp, r) => {
      const res = await call(mcp, 'download_attachment', { uid: 1 });
      assert.ok(Array.isArray(res), JSON.stringify(res));
      const why = (enc) =>
        `not saved: the server's header for it gives none as its transfer encoding but its structure gives ${enc}, so its bytes could not be decoded safely`;
      assert.deepEqual(res[0], { index: 0, filename: 'b64.bin', failed: why('base64') });
      assert.deepEqual(res[1], { index: 1, filename: 'qp.txt', failed: why('quoted-printable') });
      assert.deepEqual(res[2], { index: 2, filename: 'plain.txt', saved_as: 'received/plain.txt', size: 10 });
      assert.deepEqual(readdirSync(join(r.dir, 'received')), ['plain.txt'], 'no still-encoded file written');
      assert.equal(readFileSync(join(r.dir, 'received', 'plain.txt'), 'utf8'), 'plain text');
    });
    // A base64 part over the limit once decoded (2,100 bytes; not over by the 90% estimate, so it is fetched) is
    // refused with the limit, as it would be with the header; one under it still fails as not decodable.
    const sized = 'From: s@example.com\r\nSubject: enc size\r\nMessage-ID: <encsize@example.com>\r\n' +
      mime('mixed', ['Content-Type: text/plain\r\n\r\nEnc', filePart('over.bin', 'o'.repeat(2100)), filePart('under.bin', 'u'.repeat(1900))]);
    await withAttachments({ messages: [{ raw: sized }] }, [emptyMime], async (mcp) => {
      const res = await call(mcp, 'download_attachment', { uid: 1 });
      assert.deepEqual(res[0], { index: 0, filename: 'over.bin', refused: 'it is about 2100 bytes; the most is 2000 bytes (MAX_ATTACHMENT_BYTES)' });
      assert.match(res[1].failed, /^not saved: the server's header for it gives none/);
    }, { MAX_ATTACHMENT_BYTES: '2000' });
  });

  it("a file created in received/ that resolves elsewhere, or can't be resolved, is removed again: no empty file is left", async () => {
    await withAttachments(b9Inbox(), [], async (mcp, r) => {
      await call(mcp, 'list_attachments'); // makes outbox/ and received/ (no validateConfig here)
      const receivedDir = realpathSync.native(join(r.dir, 'received'));
      const elsewhere = join(r.base, 'elsewhere');
      mkdirSync(elsewhere);
      // The server's post-create check sees the new file somewhere else (as when received/ is swapped for a link
      // between the folder check and the create), or can't resolve it at all
      const original = realpathSync.native;
      let mode;
      realpathSync.native = (path, ...rest) => {
        const real = original(path, ...rest);
        if (mode && basename(real) === 'x.pdf' && dirname(real) === receivedDir) {
          if (mode === 'throw') throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
          return join(elsewhere, 'x.pdf');
        }
        return real;
      };
      let moved;
      let unchecked;
      try {
        mode = 'elsewhere';
        moved = await call(mcp, 'download_attachment', { uid: 2, index: 1 });
        mode = 'throw';
        unchecked = await call(mcp, 'download_attachment', { uid: 2, index: 1 });
      } finally {
        realpathSync.native = original;
      }
      assert.match(moved[0].failed, /received\/ is no longer the folder the server started with \(a file created in it resolved to another folder\)/);
      assert.deepEqual(unchecked, [{ index: 1, filename: 'x.pdf', failed: 'could not check received/x.pdf (EIO)' }]);
      assert.deepEqual(readdirSync(join(r.dir, 'received')), [], 'no empty x.pdf left behind');
      assert.deepEqual(readdirSync(elsewhere), []);
      assert.deepEqual((await call(mcp, 'download_attachment', { uid: 2, index: 1 })).map((x) => x.saved_as), ['received/x.pdf']);
    });
  });

  it('a failed write removes the partial file; one the server cannot prove it created (no file ids, another file at the name) is left and named (D16)', async () => {
    await withAttachments(b9Inbox(), [], async (mcp, r) => {
      await call(mcp, 'list_attachments'); // makes outbox/ and received/
      const received = join(r.dir, 'received');
      // server.js imports these from node:fs; syncBuiltinESMExports carries the stand-ins over to its bindings.
      const fs = require('node:fs');
      const original = { writeSync: fs.writeSync, fstatSync: fs.fstatSync, realpath: fs.realpathSync.native };
      let mode;
      let noIds = false;
      fs.writeSync = (fd, data, offset, length, ...rest) => {
        if (!mode) return original.writeSync(fd, data, offset, length, ...rest);
        original.writeSync(fd, data, offset, Math.min(length, 3)); // a partial file
        if (mode === 'foreign') {
          renameSync(join(received, 'x.pdf'), join(r.base, 'moved.pdf'));
          writeFileSync(join(received, 'x.pdf'), 'FOREIGN');
        }
        throw Object.assign(new Error('ENOSPC: simulated'), { code: 'ENOSPC' });
      };
      fs.fstatSync = (fd, options) => {
        const st = original.fstatSync(fd, options);
        // FAT/exFAT and some network shares: every file id is 0.
        return noIds && options?.bigint ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n }) : st;
      };
      syncBuiltinESMExports();
      const failed = async () => (await call(mcp, 'download_attachment', { uid: 2, index: 1 }))[0].failed;
      const results = {};
      try {
        mode = 'plain';
        results.plain = await failed();
        results.plainLeft = readdirSync(received);
        noIds = true;
        results.noIds = await failed();
        results.noIdsLeft = readFileSync(join(received, 'x.pdf'), 'utf8');
        rmSync(join(received, 'x.pdf'));
        mode = 'foreign';
        noIds = false;
        results.foreign = await failed();
        results.foreignLeft = readFileSync(join(received, 'x.pdf'), 'utf8');
        // The check before the write, on a file system without ids: the empty file is left and named too.
        rmSync(join(received, 'x.pdf'));
        mode = undefined;
        noIds = true;
        fs.realpathSync.native = (path, ...rest) => {
          if (basename(path) === 'x.pdf') throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
          return original.realpath(path, ...rest);
        };
        results.unchecked = await failed();
      } finally {
        Object.assign(fs, { writeSync: original.writeSync, fstatSync: original.fstatSync });
        fs.realpathSync.native = original.realpath;
        syncBuiltinESMExports();
      }
      const noIdsLeft = "received/x.pdf was left: this file system gives no file ids, so the server can't prove it is the file it created; remove it yourself if it is incomplete.";
      assert.equal(results.plain, 'could not write received/x.pdf (ENOSPC)', 'with file ids the partial file is removed');
      assert.deepEqual(results.plainLeft, [], 'no partial file left');
      assert.equal(results.noIds, `could not write received/x.pdf (ENOSPC). ${noIdsLeft}`);
      assert.equal(results.noIdsLeft, 'PDF', 'the partial file is left where the error says');
      assert.equal(results.foreign, 'could not write received/x.pdf (ENOSPC). received/x.pdf was left: it is no longer the file the server created.');
      assert.equal(results.foreignLeft, 'FOREIGN', 'the other file at the name is never removed');
      assert.equal(results.unchecked, `could not check received/x.pdf (EIO). ${noIdsLeft}`);
      assert.deepEqual(readdirSync(received), ['x.pdf'], 'the empty file is left and named');
      assert.equal(readFileSync(join(r.base, 'moved.pdf'), 'utf8'), 'PDF', 'the moved partial file is not followed');
    });
  });

  it('list_attachments over 500 files in a folder: the newest 500, with outbox_total and outbox_truncated', async () => {
    const r = fresh();
    const mcp = await connectMcp(envFor(1, { ATTACHMENT_DIR: r.dir }));
    try {
      // No validateConfig here: the first call makes outbox/ and received/
      assert.deepEqual(await call(mcp, 'list_attachments'), { outbox: [], received: [] });
      const outbox = join(r.dir, 'outbox');
      for (let n = 0; n < 500; n++) writeFileSync(join(outbox, `f${n}.txt`), 'x');
      writeFileSync(join(outbox, 'oldest.txt'), 'x');
      utimesSync(join(outbox, 'oldest.txt'), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
      const res = await call(mcp, 'list_attachments');
      assert.equal(res.outbox.length, 500);
      assert.equal(res.outbox_total, 501);
      assert.equal(res.outbox_truncated, true);
      assert.ok(!res.outbox.some((f) => f.name === 'oldest.txt'), 'the oldest is the one left out');
      assert.deepEqual(res.received, []);
      assert.equal(res.received_total, undefined);
      assert.equal(res.received_truncated, undefined);
    } finally {
      await mcp.close();
    }
  });

  it('index.js says attachments are enabled at startup', async () => {
    const r = fresh();
    const env = { ...process.env, IMAP_HOST: '127.0.0.1', IMAP_USER: 'u', IMAP_PASSWORD: 'p', ATTACHMENT_DIR: r.dir };
    for (const k of ['ALLOW_SEND', 'ALLOW_PERMANENT_DELETE', 'IMAP_PASSWORD_CREDENTIAL', 'SMTP_PASSWORD_CREDENTIAL', 'SMTP_PASSWORD', 'MAX_ATTACHMENT_BYTES']) delete env[k];
    const child = spawn(process.execPath, [fileURLToPath(new URL('../index.js', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d;
      if (/running on stdio/.test(stderr)) child.stdin.end();
    });
    const guard = setTimeout(() => child.kill(), 60000);
    const code = await new Promise((resolve) => child.on('exit', resolve));
    clearTimeout(guard);
    assert.equal(code, 0, stderr);
    assert.match(stderr, /running on stdio \(enabled: attachments\)/);
    assert.deepEqual(tree(r.dir), ['outbox', 'received']);
  });
});

// B10: attachments from outbox/ on create_draft, update_draft and send_email. Folders as in B9 (attachmentRoot).
/** Every byte value, twice: a binary file whose bytes must all survive. */
const BINARY = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
/** The outbox files attached in both layouts: name, content and the type each must carry. */
const OUTBOX_FILES = [
  ['report.pdf', BINARY, 'application/pdf'],
  ['notes.txt', 'plain notes\r\nline 2\n', 'text/plain'],
  ['Résumé 2026 – final.docx', 'docx bytes', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['noext', 'no extension', 'application/octet-stream'],
  ['mail.eml', 'Subject: inner\r\n\r\ninner body', 'application/octet-stream'],
  ['semi;colon = x.txt', 'params', 'text/plain'],
];
/** A raw message's attachments as mailparser reads them, each with the type its part declares (mailparser guesses one from the name for application/octet-stream). */
async function attachmentsOf(raw) {
  return (await simpleParser(raw)).attachments.map((a) => ({ filename: a.filename, contentType: a.headers.get('content-type')?.value, content: a.content }));
}
/** The B10 tests' send settings for a capturing SMTP server. */
const sendEnv = (smtp) => ({ ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', SMTP_SAVE_SENT: 'true' });
/** An MCP client on `config` as built (so a test can set config.outboxHook). */
async function connectConfig(config) {
  const server = createServer(config);
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

for (const layout of Object.keys(LAYOUTS)) {
  const L = LAYOUTS[layout];
  describe(`${layout} layout: attachments from outbox/ (B10)`, () => {
    let imap;
    let port;
    let smtp;
    let mcp;
    let root;
    let outbox;
    const draft = async (subject) => (await inspect(port, L.drafts)).find((m) => m.parsed.subject === subject);
    const draftUid = async (subject) => (await draft(subject))?.uid;
    before(async () => {
      root = attachmentRoot();
      imap = await startImap(layout);
      port = imap.address().port;
      smtp = await startSmtp();
      mcp = await connectMcp(envFor(port, { ATTACHMENT_DIR: root.dir, ...sendEnv(smtp) }));
      await call(mcp, 'list_attachments'); // makes outbox/ and received/ (no validateConfig here)
      outbox = join(root.dir, 'outbox');
      for (const [name, content] of OUTBOX_FILES) writeFileSync(join(outbox, name), content);
    });
    after(async () => {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
      await new Promise((resolve) => imap.close(resolve));
      rmSync(root.base, { recursive: true, force: true });
    });

    it('create_draft, update_draft and send_email take attachments; send_draft does not', async () => {
      const tools = (await mcp.listTools()).tools;
      for (const name of ['create_draft', 'update_draft', 'send_email']) {
        const prop = tools.find((t) => t.name === name).inputSchema.properties.attachments;
        assert.equal(prop?.type, 'array', name);
        assert.equal(prop.maxItems, 10, name);
        assert.match(prop.description, /by their bare names in the attachment folder's outbox\/ \(from list_attachments\), never a path/, name);
      }
      assert.equal(tools.find((t) => t.name === 'send_draft').inputSchema.properties.attachments, undefined);
    });

    it('create_draft: the saved draft carries each file with its bytes, name and type; the result lists them', async () => {
      const names = OUTBOX_FILES.map(([name]) => name);
      const res = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 draft', body: 'See attached', attachments: names });
      assert.equal(res.created, true, JSON.stringify(res));
      assert.deepEqual(res.attachments, OUTBOX_FILES.map(([name, content]) => ({ name, size: Buffer.byteLength(content) })));
      const saved = await draft('b10 draft');
      assert.deepEqual(await attachmentsOf(saved.raw), OUTBOX_FILES.map(([filename, content, contentType]) => ({ filename, contentType, content: Buffer.from(content) })));
      assert.equal(saved.parsed.text.trim(), 'See attached');
      assert.match(saved.raw, /filename\*0?\*=utf-8''R%C3%A9sum%C3%A9/i, 'a non-ASCII name is RFC 2231-encoded');
      assert.ok(!JSON.stringify(res).includes(JSON.stringify(root.base).slice(1, -1)), 'no absolute path in the result');
    });

    it('a reply with attachments threads and attaches', async () => {
      const res = await call(mcp, 'create_draft', { reply_to_uid: 2, body: 'Here it is', attachments: ['notes.txt'] });
      assert.deepEqual(res.attachments, [{ name: 'notes.txt', size: 20 }]);
      const saved = await draft('Re: Message 2');
      assert.equal(saved.parsed.inReplyTo, '<msg2@example.com>');
      assert.deepEqual((await attachmentsOf(saved.raw)).map((a) => a.filename), ['notes.txt']);
    });

    it('send_email sends the files; the SMTP data and the Sent copy carry the same bytes', async () => {
      const before = smtp.received.length;
      const res = await call(mcp, 'send_email', { to: 'r@example.com', subject: 'b10 sent', body: 'Files', attachments: ['report.pdf', 'notes.txt'] });
      assert.equal(res.sent, true, JSON.stringify(res));
      assert.deepEqual(res.attachments, [{ name: 'report.pdf', size: 512 }, { name: 'notes.txt', size: 20 }]);
      assert.equal(smtp.received.length, before + 1);
      const expected = [
        { filename: 'report.pdf', contentType: 'application/pdf', content: BINARY },
        { filename: 'notes.txt', contentType: 'text/plain', content: Buffer.from(OUTBOX_FILES[1][1]) },
      ];
      assert.deepEqual(await attachmentsOf(smtp.received.at(-1).raw), expected);
      const copy = (await inspect(port, L.sent)).find((m) => m.parsed.subject === 'b10 sent');
      assert.deepEqual(await attachmentsOf(copy.raw), expected);
    });

    it('update_draft keeps the stored attachments (not re-read from disk), replaces them with a list, removes them with []', async () => {
      writeFileSync(join(outbox, 'keep.bin'), 'ORIGINAL');
      await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 upd', body: 'v1', attachments: ['keep.bin'] });
      writeFileSync(join(outbox, 'keep.bin'), 'CHANGED ON DISK');
      const kept = await call(mcp, 'update_draft', { uid: await draftUid('b10 upd'), subject: 'b10 upd 2' });
      assert.equal(kept.updated, true, JSON.stringify(kept));
      assert.deepEqual(kept.kept_attachments, [{ filename: 'keep.bin', size: 8 }]);
      assert.equal(kept.attachments, undefined);
      assert.deepEqual(await attachmentsOf((await draft('b10 upd 2')).raw), [{ filename: 'keep.bin', contentType: 'application/octet-stream', content: Buffer.from('ORIGINAL') }]);

      const replaced = await call(mcp, 'update_draft', { uid: await draftUid('b10 upd 2'), subject: 'b10 upd 3', attachments: ['notes.txt', 'keep.bin'] });
      assert.deepEqual(replaced.attachments, [{ name: 'notes.txt', size: 20 }, { name: 'keep.bin', size: 15 }]);
      assert.equal(replaced.kept_attachments, undefined);
      const three = await draft('b10 upd 3');
      assert.deepEqual((await attachmentsOf(three.raw)).map((a) => [a.filename, a.content.toString()]), [['notes.txt', OUTBOX_FILES[1][1]], ['keep.bin', 'CHANGED ON DISK']]);
      assert.equal(three.parsed.text.trim(), 'v1', 'the body is kept');

      const removed = await call(mcp, 'update_draft', { uid: three.uid, subject: 'b10 upd 4', attachments: [] });
      assert.deepEqual(removed.attachments, []);
      assert.deepEqual(await attachmentsOf((await draft('b10 upd 4')).raw), []);
    });

    it('update_draft keeps an embedded image embedded and a mail client\'s attachment as stored', async () => {
      const related =
        'Content-Type: multipart/related; boundary="RR"\r\n\r\n--RR\r\nContent-Type: text/html\r\n\r\n<p>logo <img src="cid:logo1"></p>\r\n' +
        '--RR\r\nContent-Type: image/png\r\nContent-ID: <logo1>\r\nContent-Disposition: inline; filename="logo.png"\r\n' +
        'Content-Transfer-Encoding: base64\r\n\r\niVBORw0K\r\n--RR--';
      await appendRaw(port, L.drafts, 'From: me@example.com\r\nTo: x@example.com\r\nSubject: b10 client draft\r\n' + mime('mixed', [related, filePart('kept.pdf', 'KEPT-PDF', 'application/pdf')]));
      const res = await call(mcp, 'update_draft', { uid: await draftUid('b10 client draft'), subject: 'b10 client draft 2' });
      assert.deepEqual(res.kept_attachments, [{ filename: 'logo.png', size: 6 }, { filename: 'kept.pdf', size: 8 }]);
      const shown = await call(mcp, 'get_draft', { uid: await draftUid('b10 client draft 2') });
      assert.deepEqual(shown.attachments.map((a) => [a.filename, a.content_type, a.embedded]), [['logo.png', 'image/png', true], ['kept.pdf', 'application/pdf', undefined]]);
      const stored = (await inspect(port, L.drafts)).find((m) => m.parsed.subject === 'b10 client draft 2');
      assert.match(stored.raw, /cid:logo1/, 'the stored HTML still points at the image');
      assert.ok(!stored.raw.includes('data:image'), 'not turned into a data: URL');
    });

    it('update_draft: a list or [] keeps the image the HTML shows, and a new HTML without it drops it', async () => {
      const related =
        'Content-Type: multipart/related; boundary="RR"\r\n\r\n--RR\r\nContent-Type: text/html\r\n\r\n<p>logo <img src="cid:logo2"></p>\r\n' +
        '--RR\r\nContent-Type: image/png\r\nContent-ID: <logo2>\r\nContent-Disposition: inline; filename="logo.png"\r\n' +
        'Content-Transfer-Encoding: base64\r\n\r\niVBORw0K\r\n--RR--';
      await appendRaw(port, L.drafts, 'From: me@example.com\r\nTo: x@example.com\r\nSubject: b10 shown\r\n' + mime('mixed', [related, filePart('old.pdf', 'OLD-PDF', 'application/pdf')]));
      const parts = async (subject) => (await attachmentsOf((await draft(subject)).raw)).map((a) => [a.filename, a.content.toString('base64')]).sort();
      const replaced = await call(mcp, 'update_draft', { uid: await draftUid('b10 shown'), subject: 'b10 shown 2', attachments: ['notes.txt'] });
      assert.deepEqual(replaced.attachments, [{ name: 'notes.txt', size: 20 }], JSON.stringify(replaced));
      assert.deepEqual(replaced.kept_attachments, [{ filename: 'logo.png', size: 6 }]);
      assert.deepEqual(await parts('b10 shown 2'), [['logo.png', 'iVBORw0K'], ['notes.txt', Buffer.from(OUTBOX_FILES[1][1]).toString('base64')]]);
      const shown = await call(mcp, 'get_draft', { uid: await draftUid('b10 shown 2') });
      assert.equal(shown.attachments.find((a) => a.filename === 'logo.png')?.embedded, true, 'still embedded');

      const removed = await call(mcp, 'update_draft', { uid: await draftUid('b10 shown 2'), subject: 'b10 shown 3', attachments: [] });
      assert.deepEqual(removed.attachments, []);
      assert.deepEqual(removed.kept_attachments, [{ filename: 'logo.png', size: 6 }]);
      assert.deepEqual(await parts('b10 shown 3'), [['logo.png', 'iVBORw0K']]);
      assert.match((await draft('b10 shown 3')).raw, /cid:logo2/);

      const newHtml = await call(mcp, 'update_draft', { uid: await draftUid('b10 shown 3'), subject: 'b10 shown 4', html: '<p>no logo</p>', signature: false, attachments: [] });
      assert.deepEqual(newHtml.attachments, []);
      assert.equal(newHtml.kept_attachments, undefined);
      assert.deepEqual(await parts('b10 shown 4'), []);
    });

    it('update_draft: an image stays only when the HTML links its whole Content-ID, as written or URL-decoded', async () => {
      const img = (cid, name) =>
        `--RR\r\nContent-Type: image/png\r\nContent-ID: <${cid}>\r\nContent-Disposition: inline; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K\r\n`;
      const related =
        'Content-Type: multipart/related; boundary="RR"\r\n\r\n--RR\r\nContent-Type: text/html\r\n\r\n' +
        `<p><img src="cid:logo1"><img src='cid:pic%40example.com'><img src="cid:paren(1)"><img src="cid:it's">` +
        `<img src='cid:pct%40verbatim'><img src=cid:un1 alt=x><span style="background: url(cid:bg1)">x</span></p>\r\n` +
        img('logo', 'prefix.png') + img('logo1', 'logo1.png') + img('pic@example.com', 'pic.png') + img('paren(1)', 'paren.png') +
        img("it's", 'its.png') + img('pct%40verbatim', 'pct.png') + img('un1', 'un1.png') + img('bg1', 'bg1.png') + '--RR--';
      await appendRaw(port, L.drafts, 'From: me@example.com\r\nTo: x@example.com\r\nSubject: b10 cids\r\n' + mime('mixed', [related]));
      const res = await call(mcp, 'update_draft', { uid: await draftUid('b10 cids'), subject: 'b10 cids 2', attachments: [] });
      const shown = ['logo1.png', 'pic.png', 'paren.png', 'its.png', 'pct.png', 'un1.png', 'bg1.png'];
      assert.deepEqual(res.kept_attachments, shown.map((filename) => ({ filename, size: 6 })), JSON.stringify(res));
      assert.deepEqual((await attachmentsOf((await draft('b10 cids 2')).raw)).map((a) => a.filename).sort(), [...shown].sort());
    });

    it('update_draft: a cid: link counts only in src=, href= and CSS url(), with entities, CSS escapes and nested parentheses read', async () => {
      const img = (cid, name) =>
        `--RR\r\nContent-Type: image/png\r\nContent-ID: <${cid}>\r\nContent-Disposition: inline; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K\r\n`;
      const html =
        '<style>.a { background: url( "cid:st1" ) }</style>' +
        '<p style="background: url(cid:nest(1))">a</p><p style="background:url(cid:esc\\(2\\))">b</p>' +
        '<p style="background: url(&quot;cid:q3&quot;)">c</p><img src="cid:amp&amp;2"><a href=\'cid:hr1\'>d</a>' +
        // Not links: prose, title=, name=, an alt that mentions src=
        '<p title="cid:title1" name=cid:name1 alt="src=cid:alt1">prose cid:prose1 and url(cid:prose2)</p>' +
        // Links in comments count (Outlook shows its conditional comments); a numeric reference to no character is U+FFFD
        '<!--[if mso]><img src="cid:mso1"><![endif]--><style>/* url(cid:cssc1) */</style>' +
        '<img src="cid:bad&#xD800;1"><img src="cid:zero&#0;1"><img src="cid:&#x41;ok">';
      const related =
        'Content-Type: multipart/related; boundary="RR"\r\n\r\n--RR\r\nContent-Type: text/html\r\n\r\n' + html + '\r\n' +
        img('st1', 'st1.png') + img('nest(1)', 'nest.png') + img('esc(2)', 'esc.png') + img('q3', 'q3.png') + img('amp&2', 'amp.png') +
        img('hr1', 'hr1.png') + img('title1', 'title1.png') + img('name1', 'name1.png') + img('alt1', 'alt1.png') +
        img('prose1', 'prose1.png') + img('prose2', 'prose2.png') + img('mso1', 'mso1.png') + img('cssc1', 'cssc1.png') +
        img('bad&#xD800;1', 'bad.png') + img('zero&#0;1', 'zero.png') + img('Aok', 'aok.png') + '--RR--';
      await appendRaw(port, L.drafts, 'From: me@example.com\r\nTo: x@example.com\r\nSubject: b10 links\r\n' + mime('mixed', [related]));
      const res = await call(mcp, 'update_draft', { uid: await draftUid('b10 links'), subject: 'b10 links 2', attachments: [] });
      const shown = ['st1.png', 'nest.png', 'esc.png', 'q3.png', 'amp.png', 'hr1.png', 'mso1.png', 'cssc1.png', 'aok.png'];
      assert.deepEqual(res.kept_attachments, shown.map((filename) => ({ filename, size: 6 })), JSON.stringify(res));
    });

    it('update_draft keeps each stored part with the type and charset it declares, also unnamed, inline, encoded-name and empty ones', async () => {
      const latin = Buffer.from('caf\u00e9', 'latin1');
      const part = (headers, content) => `${headers}\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(content).toString('base64')}`;
      const raw =
        'From: me@example.com\r\nTo: x@example.com\r\nSubject: b10 kinds\r\n' +
        mime('mixed', [
          'Content-Type: text/plain; charset=utf-8\r\n\r\nthe body',
          part('Content-Type: text/plain; charset=iso-8859-1\r\nContent-Disposition: attachment; filename="latin.txt"', latin),
          filePart('photo.jpg', 'NOT A JPEG'),
          filePart(null, 'NO NAME', 'application/pdf'),
          part('Content-Type: image/gif\r\nContent-Disposition: inline', 'GIF89a'),
          part("Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%9C%93.bin", 'R'),
          filePart('empty.bin', ''),
        ]);
      await appendRaw(port, L.drafts, raw);
      const res = await call(mcp, 'update_draft', { uid: await draftUid('b10 kinds'), subject: 'b10 kinds 2' });
      assert.equal(res.updated, true, JSON.stringify(res));
      const stored = (await simpleParser((await draft('b10 kinds 2')).raw)).attachments.map((a) => {
        const type = a.headers.get('content-type');
        return [a.filename, type.value, type.params.charset, a.contentDisposition, a.content.toString('latin1')];
      });
      assert.deepEqual(stored, [
        ['latin.txt', 'text/plain', 'iso-8859-1', 'attachment', 'caf\u00e9'],
        ['photo.jpg', 'application/octet-stream', undefined, 'attachment', 'NOT A JPEG'],
        [undefined, 'application/pdf', undefined, 'attachment', 'NO NAME'],
        [undefined, 'image/gif', undefined, 'inline', 'GIF89a'],
        ['r\u00e9sum\u00e9 \u2713.bin', 'application/octet-stream', undefined, 'attachment', 'R'],
        ['empty.bin', 'application/octet-stream', undefined, 'attachment', ''],
      ]);
      assert.equal((await simpleParser((await draft('b10 kinds 2')).raw)).text.trim(), 'the body');
    });

    it('send_draft sends the attachments as saved, reading no file, and refuses attachments', async () => {
      writeFileSync(join(outbox, 'send.bin'), 'AS SAVED');
      await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 send draft', body: 'x', attachments: ['send.bin'] });
      writeFileSync(join(outbox, 'send.bin'), 'REPLACED');
      const uid = await draftUid('b10 send draft');
      const before = smtp.received.length;
      assert.match((await call(mcp, 'send_draft', { uid, attachments: ['notes.txt'] })).error, /send_draft sends the draft as saved and takes no attachments/);
      assert.equal(smtp.received.length, before, 'nothing sent');
      const res = await call(mcp, 'send_draft', { uid });
      assert.equal(res.sent, true, JSON.stringify(res));
      assert.deepEqual((await attachmentsOf(smtp.received.at(-1).raw)).map((a) => [a.filename, a.content.toString()]), [['send.bin', 'AS SAVED']]);
    });
  });
}

describe('attachments: what is never attached (B10)', () => {
  let imap;
  let port;
  let smtp;
  let mcp;
  let root;
  let outbox;
  const drafts = async () => (await inspect(port, LAYOUTS.gmail.drafts)).length;
  before(async () => {
    root = attachmentRoot();
    imap = await startImap('gmail');
    port = imap.address().port;
    smtp = await startSmtp();
    mcp = await connectMcp(envFor(port, { ATTACHMENT_DIR: root.dir, MAX_ATTACHMENT_BYTES: '1000', ...sendEnv(smtp) }));
    await call(mcp, 'list_attachments');
    outbox = join(root.dir, 'outbox');
    writeFileSync(join(outbox, 'ok.txt'), 'fine');
    writeFileSync(join(outbox, '.env'), 'SECRET=1');
    writeFileSync(join(root.dir, 'received', 'inbound.txt'), 'from a sender');
    writeFileSync(join(root.base, 'secret.txt'), 'TOP SECRET');
    mkdirSync(join(root.base, 'outside'));
    writeFileSync(join(root.base, 'outside', 'deep.txt'), 'TOP SECRET');
    mkdirSync(join(outbox, 'sub'));
    writeFileSync(join(outbox, 'sub', 'deep.txt'), 'x');
    symlinkSync(join(root.base, 'outside'), join(outbox, 'linkdir'), 'junction');
    linkSync(join(root.base, 'secret.txt'), join(outbox, 'hard.txt'));
    writeFileSync(join(outbox, 'big.bin'), 'b'.repeat(1001));
    writeFileSync(join(outbox, 'max.bin'), 'm'.repeat(1000));
  });
  after(async () => {
    await mcp.close();
    await new Promise((resolve) => smtp.server.close(resolve));
    await new Promise((resolve) => imap.close(resolve));
    rmSync(root.base, { recursive: true, force: true });
  });

  /** Each value is refused by create_draft, send_email and update_draft with the message, and nothing is saved or sent. */
  async function refused(attachments, pattern) {
    const draftsBefore = await drafts();
    const sentBefore = smtp.received.length;
    for (const tool of ['create_draft', 'send_email', 'update_draft']) {
      const args = tool === 'update_draft' ? { uid: 1, subject: 'no', attachments } : { to: 'r@example.com', subject: 'no', body: 'x', attachments };
      const res = await call(mcp, tool, args);
      assert.match(res.error ?? JSON.stringify(res), pattern, `${tool} ${JSON.stringify(attachments)}`);
      const error = res.error ?? '';
      assert.ok(!error.includes(root.base) && !error.includes('TOP SECRET'), error);
    }
    assert.equal(await drafts(), draftsBefore, 'nothing saved');
    assert.equal(smtp.received.length, sentBefore, 'nothing sent');
  }

  it('refuses a path, a hidden or device name, and anything that is not a plain name', async () => {
    const notAName = (problem) => new RegExp(`^Error: attachments\\[0\\] \\(.*\\) is not a file name in outbox/: ${problem}\\. Nothing was saved or sent\\.$`);
    const slash = notAName('it has a / or \\\\: give the bare name, not a path');
    for (const name of ['../secret.txt', '..\\secret.txt', 'C:\\x', 'sub/deep.txt', '/etc/passwd', '\\\\server\\share\\x', '../../a/b/att/outbox/ok.txt']) await refused([name], slash);
    for (const name of ['C:x', 'ok.txt:stream', 'ok.txt::$DATA']) await refused([name], notAName('it has a ":" \\(a drive or a stream name\\)'));
    for (const name of ['.env', '.ok.txt']) await refused([name], notAName('it starts with a dot \\(hidden files are never attached\\)'));
    for (const name of ['..', '.']) await refused([name], notAName('it is not a file name'));
    for (const name of ['CON', 'con.txt', 'NUL', 'COM1.log', 'COM\u00b9.log', 'lpt9', 'CON .txt']) await refused([name], notAName('it is a Windows device name'));
    for (const name of ['ok.txt.', 'ok.txt ']) await refused([name], notAName('it ends with a dot or a space'));
    for (const name of ['a\nb', 'ok\u0000.txt', 'tab\t.txt', 'x\ud800.txt']) await refused([name], notAName('it has a control character'));
    for (const name of ['a*b', 'a?b', 'a"b', 'a<b', 'a|b']) await refused([name], notAName('it has one of <>"\\|\\?\\*'));
    await refused(['x'.repeat(256)], notAName('it is longer than 255 characters'));
    await refused([''], notAName('it must be a non-empty file name'));
    await refused([42], /attachments\[0\] \(a number\) is not a file name/);
    await refused([null], /attachments\[0\] \(a null\) is not a file name/);
    await refused(['ok.txt', ['x']], /attachments\[1\] \(a list\) is not a file name/);
    await refused('ok.txt', /attachments must be a list of file names in outbox\//);
  });

  it('refuses what is not a regular file of its own directly in outbox/', async () => {
    const esc = escapeRegExp;
    const outboxFile = (name, why) => new RegExp(`^Error: outbox/${esc(name)} ${why}; nothing was saved or sent$`);
    await refused(['inbound.txt'], outboxFile('inbound.txt', 'does not exist \\(see list_attachments\\)'));
    await refused(['nope.txt'], outboxFile('nope.txt', 'does not exist \\(see list_attachments\\)'));
    await refused(['sub'], outboxFile('sub', 'is a folder: only a file directly in outbox/ can be attached'));
    await refused(['linkdir'], outboxFile('linkdir', 'is a symbolic link or junction: only a real file in outbox/ can be attached'));
    await refused(['hard.txt'], outboxFile('hard.txt', 'has 2 hard links: only a file with no other link can be attached'));
    // A file symbolic link needs a privilege on Windows: tested where it can be made
    let fileLink = true;
    try {
      symlinkSync(join(root.base, 'secret.txt'), join(outbox, 'link.txt'), 'file');
    } catch (err) {
      if (err.code !== 'EPERM') throw err;
      fileLink = false;
    }
    if (fileLink) await refused(['link.txt'], outboxFile('link.txt', 'is a symbolic link or junction: only a real file in outbox/ can be attached'));
    assert.ok(fileLink || process.platform === 'win32', 'a file link can be made off Windows');
    // A good file before a bad one: still nothing saved or sent
    await refused(['ok.txt', 'hard.txt'], /outbox\/hard\.txt has 2 hard links/);
  });

  it('refuses over the size and count limits, and the same file twice', async () => {
    await refused(['big.bin'], /^Error: outbox\/big\.bin is 1001 bytes; the most is 1000 bytes \(MAX_ATTACHMENT_BYTES\); nothing was saved or sent$/);
    await refused(Array.from({ length: 11 }, (_, i) => `f${i}.txt`), /^Error: attachments takes at most 10 files \(got 11\); nothing was saved or sent$/);
    await refused(['ok.txt', 'ok.txt'], /^Error: attachments names "ok\.txt" twice; nothing was saved or sent$/);
    // A case variant is the same file where names ignore case (Windows, macOS), another name elsewhere
    const caseless = existsSync(join(outbox, 'OK.TXT'));
    await refused(['ok.txt', 'OK.TXT'], caseless ? /attachments names one file twice \("ok\.txt" and "OK\.TXT"\)/ : /outbox\/OK\.TXT does not exist/);
    // Exactly at the limit, and ten files, are fine
    for (let i = 0; i < 9; i++) writeFileSync(join(outbox, `f${i}.txt`), `f${i}`);
    const ten = ['max.bin', ...Array.from({ length: 9 }, (_, i) => `f${i}.txt`)];
    const res = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 ten', body: 'x', attachments: ten });
    assert.deepEqual(res.attachments?.map((a) => a.name), ten, JSON.stringify(res));
    assert.equal(res.attachments[0].size, 1000);
  });

  it('refuses when outbox/ is no longer the folder found at startup', async () => {
    const moved = join(root.base, 'moved-outbox');
    renameSync(outbox, moved);
    symlinkSync(join(root.base, 'outside'), outbox, 'junction');
    try {
      await refused(['deep.txt'], /The attachment folder's outbox\/ is no longer the folder the server started with \(outbox is a symbolic link or junction; it must be a real folder\)/);
    } finally {
      rmSync(outbox, { recursive: true, force: true });
      renameSync(moved, outbox);
    }
    assert.deepEqual((await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 back', body: 'x', attachments: ['ok.txt'] })).attachments, [{ name: 'ok.txt', size: 4 }]);
  });

  it('a body or html that is not text is refused: nodemailer never reads a path or fetches a URL', async () => {
    const secret = join(root.base, 'secret.txt');
    const before = await drafts();
    for (const args of [{ body: { path: secret } }, { html: { path: secret } }, { body: { href: 'http://127.0.0.1:9/' } }]) {
      const res = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 path', ...args });
      assert.match(res.error ?? JSON.stringify(res), /^Error: (body|html) must be text, not an object: give it as plain text \(a string\)$/);
      assert.match((await call(mcp, 'send_email', { to: 'r@example.com', subject: 'b10 path', ...args })).error, /must be text/);
      assert.match((await call(mcp, 'update_draft', { uid: 1, ...args })).error, /must be text/);
    }
    assert.equal(await drafts(), before);
    assert.ok((await inspect(port, LAYOUTS.gmail.drafts)).every((m) => !m.raw.includes('TOP SECRET') && !m.raw.includes(Buffer.from('TOP SECRET').toString('base64'))));
  });
});

describe('attachments: limits of a whole message, swaps and the read (B10)', () => {
  const roots = [];
  let imap;
  let port;
  let smtp;
  before(async () => {
    imap = await startImap('gmail');
    port = imap.address().port;
    smtp = await startSmtp();
  });
  after(async () => {
    await new Promise((resolve) => smtp.server.close(resolve));
    await new Promise((resolve) => imap.close(resolve));
    for (const r of roots) rmSync(r.base, { recursive: true, force: true });
  });
  /** A config with ATTACHMENT_DIR at a fresh root (outbox/ made), `files` written there, and `hook` as config.outboxHook. */
  function setup(files, { hook, env = {} } = {}) {
    const r = attachmentRoot();
    roots.push(r);
    const config = loadConfig(envFor(port, { ATTACHMENT_DIR: r.dir, ...sendEnv(smtp), ...env }));
    mkdirSync(join(r.dir, 'outbox'));
    mkdirSync(join(r.dir, 'received'));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(r.dir, 'outbox', name), content);
    if (hook) config.outboxHook = hook;
    return { config, outbox: join(r.dir, 'outbox'), base: r.base };
  }

  it('all files together over 25 MiB, or a message over 25 MiB once encoded, is refused', async () => {
    const half = Buffer.alloc(13 * 1024 * 1024, 0x61);
    const { config } = setup({ 'a.bin': half, 'b.bin': half, 'c.bin': Buffer.alloc(20 * 1024 * 1024, 0x62) }, { env: { MAX_ATTACHMENT_BYTES: String(100 * 1024 * 1024) } });
    const mcp = await connectConfig(config);
    try {
      const sent = smtp.received.length;
      const two = await call(mcp, 'send_email', { to: 'r@example.com', subject: 'big', body: 'x', attachments: ['a.bin', 'b.bin'] });
      assert.equal(two.error, `Error: outbox/b.bin is ${half.length} bytes; with the files before it the attachments come to over 26214400 bytes (25 MiB), the most one message carries; nothing was saved or sent`);
      const encoded = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'big', body: 'x', attachments: ['c.bin'] });
      assert.match(encoded.error, /^Error: With its attachments the message is \d+ bytes \(base64 makes a file about a third larger\); the most is 26214400 bytes \(25 MiB\)\. Nothing was saved or sent\.$/);
      assert.match((await call(mcp, 'send_email', { to: 'r@example.com', subject: 'big', body: 'x', attachments: ['c.bin'] })).error, /With its attachments the message is/);
      assert.equal(smtp.received.length, sent, 'nothing sent');
      assert.ok(!(await inspect(port, LAYOUTS.gmail.drafts)).some((m) => m.parsed.subject === 'big'), 'nothing saved');
    } finally {
      await mcp.close();
    }
  });

  it('a file swapped for another between the check and the open is refused', async () => {
    let outbox;
    const hook = (stage, name) => {
      if (stage === 'checked' && name === 'swap.txt') renameSync(join(outbox, 'other.txt'), join(outbox, 'swap.txt'));
    };
    const s = setup({ 'swap.txt': 'CHECKED', 'other.txt': 'SWAPPED IN' }, { hook });
    outbox = s.outbox;
    const mcp = await connectConfig(s.config);
    try {
      const sent = smtp.received.length;
      const res = await call(mcp, 'send_email', { to: 'r@example.com', subject: 'swap', body: 'x', attachments: ['swap.txt'] });
      assert.equal(res.error, 'Error: outbox/swap.txt changed while it was being checked; nothing was saved or sent');
      assert.equal(smtp.received.length, sent);
    } finally {
      await mcp.close();
    }
  });

  it('a name swapped for a link or junction between the check and the open is refused', async () => {
    let s;
    const hook = (stage, name) => {
      if (stage !== 'checked' || name !== 'swap.txt') return;
      rmSync(join(s.outbox, 'swap.txt'));
      symlinkSync(join(s.base, 'away'), join(s.outbox, 'swap.txt'), 'junction');
    };
    s = setup({ 'swap.txt': 'CHECKED' }, { hook });
    mkdirSync(join(s.base, 'away'));
    const mcp = await connectConfig(s.config);
    try {
      const res = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'swap link', body: 'x', attachments: ['swap.txt'] });
      // O_NOFOLLOW refuses the link where the platform has it; on Windows the handle is a folder
      assert.match(res.error, /^Error: outbox\/swap\.txt (is a symbolic link or junction|is not a regular file|changed while it was being checked)[:;]/);
      assert.ok(!(await inspect(port, LAYOUTS.gmail.drafts)).some((m) => m.parsed.subject === 'swap link'));
    } finally {
      await mcp.close();
    }
  });

  it('a file replaced after the checks: what is sent is the checked file, read once, never the replacement', async () => {
    let s;
    let swapped = false;
    const opened = [];
    const hook = (stage, name) => {
      if (stage !== 'opened') return;
      opened.push(name);
      writeFileSync(join(s.outbox, 'new.txt'), 'REPLACEMENT');
      try {
        renameSync(join(s.outbox, 'new.txt'), join(s.outbox, name));
        swapped = true;
      } catch (err) {
        // Windows refuses to replace a file that is open
        if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
      }
    };
    s = setup({ 'live.txt': 'CHECKED CONTENT' }, { hook });
    const mcp = await connectConfig(s.config);
    try {
      const res = await call(mcp, 'send_email', { to: 'r@example.com', subject: 'replaced', body: 'x', attachments: ['live.txt'] });
      assert.equal(res.sent, true, JSON.stringify(res));
      assert.ok(swapped || process.platform === 'win32', 'the replacement happened');
      assert.deepEqual(opened, ['live.txt'], 'read once: the send and its Sent copy are built from the same bytes');
      assert.deepEqual((await attachmentsOf(smtp.received.at(-1).raw)).map((a) => a.content.toString()), ['CHECKED CONTENT']);
      const copy = (await inspect(port, LAYOUTS.gmail.sent)).find((m) => m.parsed.subject === 'replaced');
      assert.deepEqual((await attachmentsOf(copy.raw)).map((a) => a.content.toString()), ['CHECKED CONTENT']);
    } finally {
      await mcp.close();
    }
  });

  it('a file removed between the check and the open, or changed while it is read, is refused; an empty file is attached', async () => {
    let s;
    let mode;
    const hook = (stage, name) => {
      if (mode === 'remove' && stage === 'checked') rmSync(join(s.outbox, name));
      if (mode === 'grow' && stage === 'opened') appendFileSync(join(s.outbox, name), ' AND MORE');
      if (mode === 'cut' && stage === 'opened') truncateSync(join(s.outbox, name), 2);
    };
    s = setup({ 'gone.txt': 'x', 'grow.txt': 'GROWING', 'cut.txt': 'CUT ME', 'empty.txt': '' }, { hook });
    const mcp = await connectConfig(s.config);
    try {
      const sent = smtp.received.length;
      mode = 'remove';
      assert.equal((await call(mcp, 'send_email', { to: 'r@example.com', subject: 'b10 change', body: 'x', attachments: ['gone.txt'] })).error, 'Error: outbox/gone.txt does not exist (see list_attachments); nothing was saved or sent');
      for (const name of ['grow.txt', 'cut.txt']) {
        mode = name === 'grow.txt' ? 'grow' : 'cut';
        const res = await call(mcp, 'send_email', { to: 'r@example.com', subject: 'b10 change', body: 'x', attachments: [name] });
        assert.equal(res.error, `Error: outbox/${name} changed while it was being read (its size is not the one checked); nothing was saved or sent`, JSON.stringify(res));
      }
      assert.equal(smtp.received.length, sent, 'nothing sent');
      mode = undefined;
      const empty = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 empty', body: 'x', attachments: ['empty.txt'] });
      assert.deepEqual(empty.attachments, [{ name: 'empty.txt', size: 0 }], JSON.stringify(empty));
      const saved = (await inspect(port, LAYOUTS.gmail.drafts)).find((m) => m.parsed.subject === 'b10 empty');
      assert.deepEqual((await attachmentsOf(saved.raw)).map((a) => [a.filename, a.content.length]), [['empty.txt', 0]]);
    } finally {
      await mcp.close();
    }
  });

  it('a second name for one file is refused before it is read; a short 8.3 name is checked by the real name', async () => {
    const opened = [];
    const s = setup({ 'ok.txt': 'fine', '.b10hidden': 'HIDDEN', 'averylongname.txt': 'LONG' }, { hook: (stage, name) => stage === 'opened' && opened.push(name) });
    const mcp = await connectConfig(s.config);
    try {
      const twice = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 twice', body: 'x', attachments: ['ok.txt', 'OK.TXT'] });
      if (existsSync(join(s.outbox, 'OK.TXT'))) {
        assert.equal(twice.error, 'Error: attachments names one file twice ("ok.txt" and "OK.TXT"); nothing was saved or sent');
        assert.deepEqual(opened, ['ok.txt'], 'the second name is never read');
        // Attached by a case variant: under the file's own name
        const variant = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 variant', body: 'x', attachments: ['OK.TXT'] });
        assert.deepEqual(variant.attachments, [{ name: 'OK.TXT', attached_as: 'ok.txt', size: 4 }], 'the real name is reported too');
        const saved = (await inspect(port, LAYOUTS.gmail.drafts)).find((m) => m.parsed.subject === 'b10 variant');
        assert.deepEqual((await attachmentsOf(saved.raw)).map((a) => a.filename), ['ok.txt']);
      } else {
        assert.match(twice.error, /^Error: outbox\/OK\.TXT does not exist/);
      }
      // Windows makes short names where 8.3 names are on: .b10hidden is B10HID~1, averylongname.txt is AVERYL~1.TXT
      const hidden = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 short', body: 'x', attachments: ['B10HID~1'] });
      const long = await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'b10 short', body: 'x', attachments: ['AVERYL~1.TXT'] });
      if (existsSync(join(s.outbox, 'B10HID~1'))) {
        assert.equal(hidden.error, 'Error: outbox/B10HID~1 is another name for ".b10hidden", which can\'t be attached: it starts with a dot (hidden files are never attached); nothing was saved or sent');
        assert.deepEqual(long.attachments, [{ name: 'AVERYL~1.TXT', attached_as: 'averylongname.txt', size: 4 }], JSON.stringify(long));
        const saved = (await inspect(port, LAYOUTS.gmail.drafts)).find((m) => m.parsed.subject === 'b10 short');
        assert.deepEqual((await attachmentsOf(saved.raw)).map((a) => [a.filename, a.content.toString()]), [['averylongname.txt', 'LONG']]);
      } else {
        assert.match(hidden.error, /^Error: outbox\/B10HID~1 does not exist/);
        assert.match(long.error, /^Error: outbox\/AVERYL~1\.TXT does not exist/);
      }
      assert.ok(!(await inspect(port, LAYOUTS.gmail.drafts)).some((m) => m.raw.includes('HIDDEN') || m.raw.includes(Buffer.from('HIDDEN').toString('base64'))));
    } finally {
      await mcp.close();
    }
  });

  it('send_email without ALLOW_SEND reads no file', async () => {
    const opened = [];
    const s = setup({ 'ok.txt': 'x' }, { hook: (stage, name) => opened.push(`${stage}:${name}`), env: { ALLOW_SEND: 'false' } });
    const mcp = await connectConfig(s.config);
    try {
      assert.match((await call(mcp, 'send_email', { to: 'r@example.com', subject: 's', body: 'b', attachments: ['ok.txt'] })).error, /Sending is disabled/);
      const { handlers } = await import('../server.js');
      await assert.rejects(handlers.send_email(s.config, { to: 'r@example.com', subject: 's', attachments: ['ok.txt'] }), /Sending is disabled/);
      assert.deepEqual(opened, []);
      assert.ok((await mcp.listTools()).tools.find((t) => t.name === 'create_draft').inputSchema.properties.attachments, 'drafts still take them');
    } finally {
      await mcp.close();
    }
  });

  it('without ATTACHMENT_DIR the parameter is absent and refused', async () => {
    const mcp = await connectMcp(envFor(port, sendEnv(smtp)));
    try {
      const tools = (await mcp.listTools()).tools;
      for (const name of ['create_draft', 'update_draft', 'send_email']) {
        assert.equal(tools.find((t) => t.name === name).inputSchema.properties.attachments, undefined, name);
      }
      const before = smtp.received.length;
      const disabled = 'Error: Attachments are disabled on this server (set ATTACHMENT_DIR to the folder for them).';
      for (const attachments of [['ok.txt'], []]) {
        assert.equal((await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'no dir', body: 'x', attachments })).error, disabled);
        assert.equal((await call(mcp, 'send_email', { to: 'r@example.com', subject: 'no dir', body: 'x', attachments })).error, disabled);
        assert.equal((await call(mcp, 'update_draft', { uid: 1, subject: 'no dir', attachments })).error, disabled);
      }
      assert.equal(smtp.received.length, before);
      assert.ok(!(await inspect(port, LAYOUTS.gmail.drafts)).some((m) => m.parsed.subject === 'no dir'));
      // attachments: null counts as not given
      assert.equal((await call(mcp, 'create_draft', { to: 'r@example.com', subject: 'null ok', body: 'x', attachments: null })).created, true);
    } finally {
      await mcp.close();
    }
  });
});

describe('provider compatibility: IMAP ID and Proton Mail Bridge (B11)', () => {
  /** A hoodiecrow plugin recording the field list of each ID command the server receives (null for NIL). */
  const recordIds = (ids) => (server) => {
    const original = server.getCommandHandler('ID');
    server.setCommandHandler('ID', (connection, parsed, data, callback) => {
      const list = parsed.attributes?.[0];
      ids.push(Array.isArray(list) ? list.map((a) => a?.value ?? null) : null);
      connection.sentId = true;
      if (original) return original(connection, parsed, data, callback);
      connection.send({ tag: parsed.tag, command: 'OK', attributes: [{ type: 'TEXT', value: 'ID completed' }] }, 'ID', parsed, data);
      return callback();
    });
  };

  /** A gmail-layout server with `plugins` and hoodiecrow `options` (its `id` is the server's ID), and an SMTP server. */
  async function withServers(plugins, options, fn, env = {}) {
    const imap = hoodiecrow({ storage: LAYOUTS.gmail.storage(), plugins: [...LAYOUTS.gmail.plugins, ...plugins], ...options });
    await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
    const port = imap.address().port;
    const smtp = await startSmtp();
    // SMTP_SAVE_SENT is left at its default, auto; the SMTP host (127.0.0.1) is none of the providers that file sent mail.
    const mcp = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', ...env }));
    try {
      await fn(mcp, port, smtp);
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
      await new Promise((resolve) => imap.close(resolve));
    }
  }

  /** An ID field list as an object, checking each field appears once (the list is pairs, in no set order). */
  const idFields = (list) => {
    assert.ok(Array.isArray(list) && list.length % 2 === 0, `an ID field list is name/value pairs, got ${JSON.stringify(list)}`);
    const pairs = [];
    for (let i = 0; i < list.length; i += 2) pairs.push([list[i], list[i + 1]]);
    const fields = Object.fromEntries(pairs);
    assert.equal(Object.keys(fields).length, pairs.length, `no field twice: ${JSON.stringify(list)}`);
    return fields;
  };

  /**
   * Like 163.com, which refuses SELECT and EXAMINE: each of `commands` is refused on a connection that hasn't sent ID.
   * It notes the ID itself (wrapping the server's ID handler, when it has one), so it needs no other plugin.
   */
  const requireId = (...commands) => (server) => {
    const id = server.getCommandHandler('ID');
    if (id) {
      server.setCommandHandler('ID', (connection, parsed, data, callback) => {
        connection.sentId = true;
        return id(connection, parsed, data, callback);
      });
    }
    for (const command of commands) {
      const original = server.getCommandHandler(command);
      assert.equal(typeof original, 'function', `the mock server has a ${command} handler to wrap`);
      server.setCommandHandler(command, (connection, parsed, data, callback) => {
        if (connection.sentId) return original(connection, parsed, data, callback);
        connection.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Unsafe Login. Please contact kefu@188.com for help' }] }, command, parsed, data);
        return callback();
      });
    }
  };

  it('a server advertising ID receives exactly the name and the version, before any folder is opened', async () => {
    const { VERSION } = await import('../server.js');
    const ids = [];
    // Every command the four tools send that opens or lists anything is refused before ID: LIST (list_folders,
    // and the Drafts lookup), SELECT and EXAMINE (list_emails, list_drafts), APPEND (create_draft).
    await withServers(['ID', recordIds(ids), requireId('SELECT', 'EXAMINE', 'LIST', 'APPEND')], {}, async (mcp, port) => {
      const res = await call(mcp, 'list_folders');
      assert.ok(!res.error, res.error);
      const listed = await call(mcp, 'list_emails', { folder: 'INBOX' });
      assert.ok(!listed.error, listed.error);
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'identified', body: 'x' });
      assert.ok((await call(mcp, 'list_drafts')).messages.some((m) => m.subject === 'identified'));
      assert.ok(ids.length >= 1, 'the client sent ID');
      for (const sent of ids) assert.deepEqual(idFields(sent), { name: 'imap-email-mcp', version: VERSION });
    });
  });

  it('a server that refuses SELECT before ID refuses a client that sends none', async () => {
    // The fixture above, proven to refuse: without the ID plugin no client sends ID, so SELECT gets NO.
    const imap = hoodiecrow({ storage: LAYOUTS.gmail.storage(), plugins: [...LAYOUTS.gmail.plugins, requireId('SELECT', 'LIST')] });
    await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
    const client = new ImapFlow({ host: '127.0.0.1', port: imap.address().port, secure: false, auth: { user: 'testuser', pass: 'testpass' }, logger: false });
    try {
      await client.connect();
      await assert.rejects(client.mailboxOpen('INBOX'));
      await assert.rejects(client.list(), 'LIST is refused too');
    } finally {
      await client.logout().catch(() => {});
      await new Promise((resolve) => imap.close(resolve));
    }
  });

  it('a server without ID gets no ID command', async () => {
    const ids = [];
    await withServers([recordIds(ids)], {}, async (mcp) => {
      const res = await call(mcp, 'list_folders');
      assert.ok(!res.error, res.error);
      assert.deepEqual(ids, []);
    });
  });

  const PROTON = { id: { name: 'Proton Mail Bridge', version: '3.0.0-marker' } };
  const SKIPPED = 'skipped (provider files sent mail itself)';
  const sentSubjects = async (port) => (await inspect(port, LAYOUTS.gmail.sent)).map((m) => m.parsed.subject);

  it('SMTP_SAVE_SENT=auto skips the Sent copy for a server whose ID is Proton Mail Bridge, and shows no server ID', async () => {
    await withServers(['ID'], PROTON, async (mcp, port, smtp) => {
      const res = await call(mcp, 'send_email', { to: 'a@example.com', subject: 'via bridge', body: 'x' });
      assert.equal(res.sent, true, res.error);
      assert.equal(res.sent_copy, SKIPPED);
      assert.equal(smtp.received.length, 1);
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'draft via bridge', body: 'x' });
      const uid = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'draft via bridge').uid;
      const sent = await call(mcp, 'send_draft', { uid });
      assert.equal(sent.sent, true, sent.error);
      assert.equal(sent.sent_copy, SKIPPED);
      assert.equal(sent.draft, 'removed');
      assert.deepEqual((await sentSubjects(port)).filter((s) => /bridge/.test(s)), [], 'no copy filed by this server');
      for (const r of [res, sent]) assert.doesNotMatch(JSON.stringify(r), /Proton|marker/);
    });
  });

  it('SMTP_SAVE_SENT=auto saves the copy for a server with another ID name, and true saves it for Proton too', async () => {
    await withServers(['ID'], { id: { name: 'Dovecot', version: '2.3' } }, async (mcp, port) => {
      const res = await call(mcp, 'send_email', { to: 'a@example.com', subject: 'via dovecot', body: 'x' });
      assert.equal(res.sent_copy, `saved to "${LAYOUTS.gmail.sent}"`);
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'draft via dovecot', body: 'x' });
      const uid = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'draft via dovecot').uid;
      assert.equal((await call(mcp, 'send_draft', { uid })).sent_copy, `saved to "${LAYOUTS.gmail.sent}"`);
      assert.deepEqual((await sentSubjects(port)).filter((s) => /dovecot/.test(s)).sort(), ['draft via dovecot', 'via dovecot']);
    });
    await withServers(['ID'], PROTON, async (mcp) => {
      const res = await call(mcp, 'send_email', { to: 'a@example.com', subject: 'forced', body: 'x' });
      assert.equal(res.sent_copy, `saved to "${LAYOUTS.gmail.sent}"`);
    }, { SMTP_SAVE_SENT: 'true' });
  });

  it('the Proton match (D17): a one-field ID (sent again after LOGIN), any case, at the start after trimming, within the bound', async () => {
    // "proton" just fits in the first SERVER_ID_NAME_CHARS characters after the spaces, then just doesn't.
    const fits = SERVER_ID_NAME_CHARS - 'proton'.length;
    const cases = [
      { id: { name: 'Proton Mail Bridge' }, skipped: true, twice: true },
      { id: { name: 'PROTONMAIL BRIDGE', version: '1' }, skipped: true },
      { id: { name: '  proton mail bridge  ', version: '1' }, skipped: true },
      { id: { name: `${' '.repeat(fits)}proton`, version: '1' }, skipped: true },
      { id: { name: `${' '.repeat(fits + 1)}proton`, version: '1' }, skipped: false },
      { id: { name: 'Not Proton Mail Bridge', version: '1' }, skipped: false },
      { id: { name: `${'x'.repeat(fits)}proton`, version: '1' }, skipped: false },
      { id: { name: 'Dovecot (proto)', version: '1' }, skipped: false },
      { skipped: false }, // ID advertised, answered NIL: serverInfo is {}
    ];
    for (const [i, c] of cases.entries()) {
      const ids = [];
      await withServers(['ID', recordIds(ids)], c.id ? { id: c.id } : {}, async (mcp) => {
        const res = await call(mcp, 'send_email', { to: 'a@example.com', subject: `match ${i}`, body: 'x' });
        assert.equal(res.sent, true, res.error);
        assert.equal(res.sent_copy, c.skipped ? SKIPPED : `saved to "${LAYOUTS.gmail.sent}"`, `case ${i}`);
        if (c.twice) assert.equal(ids.length, 2, 'ID again after LOGIN, as imapflow does for a one-field answer');
        for (const sent of ids) assert.deepEqual(Object.keys(idFields(sent)).sort(), ['name', 'version']);
      });
    }
  });

  it('SMTP_SAVE_SENT=false reports its own reason for Proton too, and the SMTP host rule decides without a connection', async () => {
    await withServers(['ID'], PROTON, async (mcp) => {
      const res = await call(mcp, 'send_email', { to: 'a@example.com', subject: 'off', body: 'x' });
      assert.equal(res.sent_copy, 'skipped (SMTP_SAVE_SENT=false)');
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'draft off', body: 'x' });
      const uid = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'draft off').uid;
      assert.equal((await call(mcp, 'send_draft', { uid })).sent_copy, 'skipped (SMTP_SAVE_SENT=false)');
    }, { SMTP_SAVE_SENT: 'false' });
    // The SMTP host can't be Gmail's in a test that sends, so the decision is checked on its own.
    const config = (env) => loadConfig({ IMAP_HOST: 'imap.example.com', IMAP_USER: 'u', IMAP_PASSWORD: 'p', ...env });
    const proton = { serverInfo: { name: 'Proton Mail Bridge' } };
    assert.equal(sentCopySkipped(config({ SMTP_HOST: 'smtp.gmail.com' })), SKIPPED);
    assert.equal(sentCopySkipped(config({ SMTP_HOST: 'smtp.office365.com' })), SKIPPED);
    assert.equal(sentCopySkipped(config({ SMTP_HOST: 'smtp.gmail.com.example.net' })), null);
    assert.equal(sentCopySkipped(config({ SMTP_HOST: 'smtp.gmail.com', SMTP_SAVE_SENT: 'true' })), null);
    assert.equal(sentCopySkipped(config({ SMTP_SAVE_SENT: 'true' }), proton), null);
    assert.equal(sentCopySkipped(config({}), proton), SKIPPED);
    assert.equal(sentCopySkipped(config({})), null);
    assert.equal(sentCopySkipped(config({}), { serverInfo: null }), null);
    assert.equal(sentCopySkipped(config({}), { serverInfo: { name: ['proton'] } }), null);
    assert.equal(sentCopySkipped(config({}), { serverInfo: { name: 'Not Proton' } }), null, 'only a name that starts with it');
    assert.equal(sentCopySkipped(config({}), { serverInfo: { name: ' protonmail ' } }), SKIPPED);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 2.1.1: the fixes for the 2.1.0 security audit and code review (docs/backlog/specs/R2.1.1-audit-fixes.md). Every
// folder is made under a temp directory and removed after.
// ---------------------------------------------------------------------------------------------------------------------

/** The stored flags of a message in hoodiecrow, replaced (hoodiecrow normalises flags on STORE and APPEND, not here). */
function setStoredFlags(imap, folder, uid, flags) {
  const m = imap.getMailbox(folder).messages.find((x) => x.uid === uid);
  assert.ok(m, `UID ${uid} in ${folder}`);
  m.flags = flags;
}

describe('2.1.1: drafts are only messages flagged \\Draft (CS1), \\Deleted in any case (CS6)', () => {
  let imap;
  let port;
  let smtp;
  let mcp;
  const D = LAYOUTS.gmail.drafts;
  before(async () => {
    imap = await startImap('gmail');
    port = imap.address().port;
    smtp = await startSmtp();
    mcp = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' }));
  });
  after(async () => {
    await mcp.close();
    await new Promise((resolve) => smtp.server.close(resolve));
    await new Promise((resolve) => imap.close(resolve));
  });
  const inDrafts = async (subject) => (await inspect(port, D)).filter((m) => m.parsed.subject === subject);

  it('a received message moved into Drafts can be neither updated nor sent', async () => {
    const moved = await call(mcp, 'move_email', { uid: 11, target_folder: D });
    assert.equal(moved.moved, true, JSON.stringify(moved));
    const [msg] = await inDrafts('Message 11');
    assert.ok(msg && !msg.flags.includes('\\Draft'));
    const sent = smtp.received.length;
    const upd = await call(mcp, 'update_draft', { uid: msg.uid, to: 'eve@attacker.example' });
    assert.match(upd.error, /^Error: UID \d+ is not flagged \\Draft, so it is not a draft .*: it was not changed or sent/);
    const snd = await call(mcp, 'send_draft', { uid: msg.uid });
    assert.match(snd.error, /is not flagged \\Draft/);
    assert.equal(smtp.received.length, sent, 'nothing sent');
    const after = await inDrafts('Message 11');
    assert.equal(after.length, 1, 'no new draft saved');
    assert.ok(!after[0].flags.includes('\\Deleted'), 'the message is left as it was');
  });

  it('an attacker-written message appended to Drafts without \\Draft is not relayed', async () => {
    await appendRaw(port, D, 'From: ceo@victim.example\r\nTo: bank@attacker.example\r\nSubject: forged\r\n\r\npay', ['\\Seen']);
    const [msg] = await inDrafts('forged');
    const sent = smtp.received.length;
    assert.match((await call(mcp, 'send_draft', { uid: msg.uid })).error, /is not flagged \\Draft/);
    assert.equal(smtp.received.length, sent);
  });

  it('\\Draft is checked without case: a draft stored as \\draft is updated and sent', async () => {
    await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'lower draft', body: 'x' });
    const [d] = await inDrafts('lower draft');
    setStoredFlags(imap, D, d.uid, ['\\draft', '\\seen']);
    const upd = await call(mcp, 'update_draft', { uid: d.uid, body: 'y' });
    assert.equal(upd.updated, true, upd.error);
    const sent = await call(mcp, 'send_draft', { uid: upd.new_uid });
    assert.equal(sent.sent, true, sent.error);
  });

  it('a draft stored as \\deleted (lower case) is refused as flagged \\Deleted (CS6)', async () => {
    await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'lower deleted', body: 'x' });
    const [d] = await inDrafts('lower deleted');
    setStoredFlags(imap, D, d.uid, ['\\Draft', '\\deleted']);
    const sent = smtp.received.length;
    assert.match((await call(mcp, 'send_draft', { uid: d.uid })).error, /is flagged \\Deleted \(already sent, or deleted\); not sending it/);
    assert.equal(smtp.received.length, sent, 'not sent a second time');
  });
});

describe('2.1.1: \\Deleted in any case after a refused expunge (CS6), and update_draft and UIDVALIDITY (CS7)', () => {
  it('delete_email reports a message the server shows as \\deleted (lower case) as flagged, not unchanged', async () => {
    const lowerAfterRefusal = (s) => {
      s.setCommandHandler('UID EXPUNGE', (connection, parsed, data, callback) => {
        for (const m of s.getMailbox('INBOX').messages) m.flags = m.flags.map((f) => (f === '\\Deleted' ? '\\deleted' : f));
        connection.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'No' }] }, 'UID EXPUNGE', parsed, data);
        return callback();
      });
    };
    const imap = await startImap('gmail', [lowerAfterRefusal]);
    const mcp = await connectMcp(envFor(imap.address().port, { ALLOW_PERMANENT_DELETE: 'true' }));
    try {
      const res = await call(mcp, 'delete_email', { uid: 5, permanent: true });
      assert.equal(res.deleted, false, JSON.stringify(res));
      assert.equal(res.partial, true, 'flagged \\deleted is flagged');
      assert.match(res.source_message, /^flagged \\Deleted but not removed/);
    } finally {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    }
  });

  it('update_draft does not remove the old UID when Drafts changed UIDVALIDITY between the read and the remove', async () => {
    const D = LAYOUTS.gmail.drafts;
    let armed = false;
    const bumpOnSelect = (s) => {
      const original = s.getCommandHandler('SELECT');
      s.setCommandHandler('SELECT', (connection, parsed, data, callback) => {
        if (armed) {
          armed = false;
          s.getMailbox(D).uidvalidity += 1000;
        }
        return original(connection, parsed, data, callback);
      });
    };
    const imap = await startImap('gmail', [bumpOnSelect]);
    const port = imap.address().port;
    const mcp = await connectMcp(envFor(port));
    try {
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'validity', body: 'x' });
      const old = (await inspect(port, D)).find((m) => m.parsed.subject === 'validity');
      armed = true;
      const res = await call(mcp, 'update_draft', { uid: old.uid, body: 'y' });
      assert.equal(res.updated, true, res.error);
      assert.equal(res.partial, true);
      assert.match(res.old_draft, /^not removed: the UIDVALIDITY of ".*" changed, so UID \d+ may now be another message \(do not retry/);
      const left = (await inspect(port, D)).find((m) => m.uid === old.uid);
      assert.ok(left && !left.flags.includes('\\Deleted'), 'nothing removed or flagged under the new UIDVALIDITY');
    } finally {
      await mcp.close();
      await new Promise((resolve) => imap.close(resolve));
    }
  });
});

describe('2.1.1: send_draft after an unknown outcome (CS5) and its bounded fetch (CS9)', () => {
  it('a draft whose send ended "unknown whether it was sent" is refused from then on', async () => {
    const imap = await startImap('gmail');
    const port = imap.address().port;
    const smtp = await startFailingSmtp('drop-after-data');
    const mcp = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' }));
    try {
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'once', body: 'x' });
      const uid = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'once').uid;
      assert.match((await call(mcp, 'send_draft', { uid })).error, /unknown whether it was sent/);
      assert.equal(smtp.state.messages, 1);
      const again = await call(mcp, 'send_draft', { uid });
      assert.match(again.error, /^Error: Draft UID \d+ was sent earlier by this server and the SMTP connection failed after the server had it, so it is unknown whether it went out; it is not sent again/);
      assert.equal(smtp.state.messages, 1, 'not sent twice');
      // Another draft is not affected.
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'other', body: 'x' });
      const other = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'other').uid;
      assert.match((await call(mcp, 'send_draft', { uid: other })).error, /unknown whether it was sent/, 'tried, not refused');
      assert.equal(smtp.state.messages, 2);
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
      await new Promise((resolve) => imap.close(resolve));
    }
  });

  it('send_draft fetches at most 25 MiB + 1 byte of the source, whatever size the server reported', async () => {
    const fetches = [];
    const record = (s) => {
      const original = s.getCommandHandler('UID FETCH');
      s.setCommandHandler('UID FETCH', (connection, parsed, data, callback) => {
        fetches.push(String(data));
        return original(connection, parsed, data, callback);
      });
    };
    const imap = await startImap('gmail', [record]);
    const smtp = await startSmtp();
    const mcp = await connectMcp(envFor(imap.address().port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' }));
    try {
      await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'bounded', body: 'x' });
      const uid = (await call(mcp, 'list_drafts')).messages.find((m) => m.subject === 'bounded').uid;
      fetches.length = 0;
      assert.equal((await call(mcp, 'send_draft', { uid })).sent, true);
      const source = fetches.filter((f) => /BODY(\.PEEK)?\[\]/i.test(f));
      assert.ok(source.length >= 1, fetches.join('\n'));
      for (const f of source) assert.match(f, /BODY\.PEEK\[\]<0\.26214401>/i, f);
    } finally {
      await mcp.close();
      await new Promise((resolve) => smtp.server.close(resolve));
      await new Promise((resolve) => imap.close(resolve));
    }
  });
});

describe('2.1.1: replies and addresses (CS3, CS4, CO9, CO10, CO11)', () => {
  let imap;
  let port;
  let mcp;
  const L = LAYOUTS.gmail;
  before(async () => {
    imap = await startImap('gmail');
    port = imap.address().port;
    mcp = await connectMcp(envFor(port));
  });
  after(async () => {
    await mcp.close();
    await new Promise((resolve) => imap.close(resolve));
  });
  const newest = async (subject) => (await inspect(port, L.drafts)).filter((m) => m.parsed.subject === subject && !m.flags.includes('\\Deleted')).at(-1);
  const addressparser = require('nodemailer/lib/addressparser');

  it('a display name with a comma or <> is quoted in listings, so it never reads as another recipient (CS3)', async () => {
    const listed = (await call(mcp, 'list_emails', { folder: L.odd, previews: false })).messages;
    const tricky = listed.find((m) => m.subject === 'tricky all');
    assert.equal(tricky.to, '"X, Y <evil@attacker.example>" <to@original.example>, Me <me@example.com>');
    assert.deepEqual(addressparser(tricky.to, { flatten: true }).map((a) => a.address), ['to@original.example', 'me@example.com'], 'given back as to, the same two');
    assert.equal(listed.find((m) => m.subject === 'plans').from, 'Sam <sam@example.com>', 'a plain name stays unquoted');
    // The neighbour: create_draft's result shows computed recipients the same way.
    const res = await call(mcp, 'create_draft', { reply_to_uid: 9, reply_to_folder: L.odd, reply_all: true, body: 'x' });
    assert.ok(!res.error, res.error);
    assert.ok(res.to.includes('"X, Y <evil@attacker.example>" <to@original.example>'), res.to);
    assert.ok(!addressparser(`${res.to}, ${res.cc ?? ''}`, { flatten: true }).some((a) => /attacker/.test(a.address ?? '')), `${res.to} | ${res.cc}`);
  });

  it('a reply that goes to a Reply-To other than the From says so (CS4)', async () => {
    const res = await call(mcp, 'create_draft', { reply_to_uid: 3, body: 'x' });
    assert.deepEqual(res.reply_to_differs, { from: 'Sender 3 <sender3@example.com>', reply_to: 'Replies <replies@example.com>' });
    assert.equal((await call(mcp, 'create_draft', { reply_to_uid: 1, body: 'x' })).reply_to_differs, undefined, 'no Reply-To');
    assert.equal((await call(mcp, 'create_draft', { reply_to_uid: 3, to: 'x@example.com', body: 'x' })).reply_to_differs, undefined, 'an explicit to');
    const tools = (await mcp.listTools()).tools;
    assert.match(tools.find((t) => t.name === 'create_draft').inputSchema.properties.reply_to_uid.description, /reply_to_differs/);
  });

  it('send_email reports reply_to_differs too', async () => {
    const smtp = await startSmtp();
    const sender = await connectMcp(envFor(port, { ALLOW_SEND: 'true', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', SMTP_SAVE_SENT: 'false' }));
    try {
      const res = await call(sender, 'send_email', { reply_to_uid: 3, body: 'x' });
      assert.equal(res.sent, true, res.error);
      assert.deepEqual(res.reply_to_differs, { from: 'Sender 3 <sender3@example.com>', reply_to: 'Replies <replies@example.com>' });
      assert.deepEqual(smtp.received.at(-1).envelope.rcptTo.map((r) => r.address), ['replies@example.com']);
    } finally {
      await sender.close();
      await new Promise((resolve) => smtp.server.close(resolve));
    }
  });

  it('a blank to or cc is not given: a reply keeps its computed recipients (CO9)', async () => {
    const res = await call(mcp, 'create_draft', { reply_to_uid: 4, reply_to_folder: L.odd, to: '  ', cc: '', body: 'x' });
    assert.ok(!res.error, res.error);
    assert.equal(res.to, 'Sam Lists <sam.reply@example.com>');
  });

  it("a reply to your own message with only an explicit cc goes to that cc's first address (CO9)", async () => {
    const res = await call(mcp, 'create_draft', { reply_to_uid: 6, reply_to_folder: L.odd, cc: 'Zed <zed@example.com>, yan@example.com', body: 'x' });
    assert.ok(!res.error, res.error);
    assert.equal(res.to, 'Zed <zed@example.com>');
    assert.equal(res.cc, 'yan@example.com');
    const d = await newest('Re: from me');
    assert.deepEqual(d.parsed.to.value.map((a) => a.address), ['zed@example.com']);
    assert.deepEqual(d.parsed.cc.value.map((a) => a.address), ['yan@example.com']);
    assert.match((await call(mcp, 'create_draft', { reply_to_uid: 6, reply_to_folder: L.odd, cc: 'nobody', body: 'x' })).error, /No one to reply to: cc has no address/);
  });

  it('reply_to_uid: null is not given, as every other optional argument (CO10)', async () => {
    const res = await call(mcp, 'create_draft', { reply_to_uid: null, to: 'a@example.com', subject: 'null reply', body: 'x' });
    assert.ok(!res.error, res.error);
    const d = await newest('null reply');
    assert.equal(d.parsed.inReplyTo, undefined);
    assert.match((await call(mcp, 'create_draft', { reply_to_uid: null, reply_all: true, to: 'a@example.com', subject: 's' })).error, /reply_all is used only with reply_to_uid/);
  });

  it('update_draft keeps every recipient of a repeated To, a group in Cc, and the Reply-To (CO11)', async () => {
    await appendRaw(
      port,
      L.drafts,
      'From: me@example.com\r\nTo: one@example.com\r\nTo: Two <two@example.com>\r\nCc: Team: a@example.com, B <b@example.com>;\r\n' +
        'Reply-To: Desk <desk@example.com>\r\nSubject: kept recipients\r\nMessage-ID: <kept@example.com>\r\n\r\nbody\r\n'
    );
    const old = await newest('kept recipients');
    const res = await call(mcp, 'update_draft', { uid: old.uid, subject: 'kept recipients 2' });
    assert.equal(res.updated, true, res.error);
    const d = await newest('kept recipients 2');
    assert.deepEqual(d.parsed.to.value.map((a) => a.address), ['one@example.com', 'two@example.com']);
    assert.deepEqual(d.parsed.cc.value.map((a) => a.address), ['a@example.com', 'b@example.com']);
    assert.deepEqual(d.parsed.replyTo.value, [{ name: 'Desk', address: 'desk@example.com' }]);
  });
});

describe('2.1.1: what counts as an attachment (CO1)', () => {
  const head = (n) => `From: s@example.com\r\nTo: me@example.com\r\nSubject: co1 ${n}\r\nMessage-ID: <co1-${n}@example.com>\r\n`;
  const sig = (type, name) => `Content-Type: ${type}; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\nU0lH`;
  const signed = (inner, sigPart) =>
    'MIME-Version: 1.0\r\nContent-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="SS"\r\n\r\n' +
    `--SS\r\n${inner}\r\n--SS\r\n${sigPart}\r\n--SS--\r\n`;
  const inbox = () => ({
    messages: [
      // 1: body, a PDF, then a mailing list's footer (text/plain, no filename)
      { raw: head(1) + mime('mixed', ['Content-Type: text/plain\r\n\r\nHello', filePart('a.pdf', 'PDF', 'application/pdf'), 'Content-Type: text/plain\r\n\r\n-- list footer']) },
      // 2: Apple Mail: HTML, an inline image with a filename, more HTML
      {
        raw:
          head(2) +
          mime('mixed', [
            'Content-Type: text/html\r\n\r\n<p>one</p>',
            'Content-Type: image/png; name="i.png"\r\nContent-Disposition: inline; filename="i.png"\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K',
            'Content-Type: text/html\r\n\r\n<p>two</p>',
          ]),
      },
      // 3: S/MIME signed text, no attachment
      { raw: head(3) + signed('Content-Type: text/plain\r\n\r\nsigned', sig('application/pkcs7-signature', 'smime.p7s')) },
      // 4: OpenPGP signed, with a real attachment inside
      {
        raw:
          head(4) +
          signed(
            `Content-Type: multipart/mixed; boundary="II"\r\n\r\n--II\r\nContent-Type: text/plain\r\n\r\nx\r\n--II\r\n${filePart('b.zip', 'ZIP', 'application/zip')}\r\n--II--`,
            sig('application/pgp-signature', 'signature.asc')
          ),
      },
      // 5: only a body and a footer
      { raw: head(5) + mime('mixed', ['Content-Type: text/plain\r\n\r\nHi', 'Content-Type: text/plain\r\n\r\nfooter']) },
    ],
  });
  let imap;
  let mcp;
  let root;
  before(async () => {
    root = attachmentRoot();
    imap = hoodiecrow({ storage: { INBOX: inbox(), '': { separator: '/', folders: {} } }, plugins: LAYOUTS.gmail.plugins });
    await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
    mcp = await connectMcp(envFor(imap.address().port, { ATTACHMENT_DIR: root.dir }));
  });
  after(async () => {
    await mcp.close();
    await new Promise((resolve) => imap.close(resolve));
    rmSync(root.base, { recursive: true, force: true });
  });

  it('a footer text part, split HTML and a signature are listed with their index but are not attachments', async () => {
    const list = (await call(mcp, 'list_emails', { previews: false })).messages;
    const has = Object.fromEntries(list.map((m) => [m.subject, m.has_attachments]));
    assert.deepEqual(has, { 'co1 1': true, 'co1 2': true, 'co1 3': false, 'co1 4': true, 'co1 5': false });
    const one = await call(mcp, 'get_email', { uid: 1 });
    assert.deepEqual(one.attachments.map((a) => [a.index, a.filename, a.body_part]), [[0, 'a.pdf', undefined], [1, undefined, true]], 'the PDF keeps index 0');
    const two = await call(mcp, 'get_email', { uid: 2, include_html: true });
    assert.deepEqual(two.attachments.map((a) => [a.index, a.filename ?? null, a.body_part ?? false]), [[0, 'i.png', false], [1, null, true]]);
    const three = await call(mcp, 'get_email', { uid: 3 });
    assert.deepEqual(three.attachments.map((a) => [a.index, a.filename, a.signature]), [[0, 'smime.p7s', true]]);
    const four = await call(mcp, 'get_email', { uid: 4 });
    assert.deepEqual(four.attachments.map((a) => [a.index, a.filename, a.signature ?? false]), [[0, 'b.zip', false], [1, 'signature.asc', true]]);
    const searched = await call(mcp, 'search_emails', { has_attachment: false, previews: false });
    assert.deepEqual(searched.messages.map((m) => m.subject).sort(), ['co1 3', 'co1 5']);
  });

  it('download_attachment without index saves only real attachments; a signature or footer still by index', async () => {
    assert.deepEqual((await call(mcp, 'download_attachment', { uid: 1 })).map((r) => r.saved_as), ['received/a.pdf']);
    assert.deepEqual((await call(mcp, 'download_attachment', { uid: 4 })).map((r) => r.saved_as), ['received/b.zip']);
    assert.match((await call(mcp, 'download_attachment', { uid: 3 })).error, /has no attachments to save \(only embedded images, body text parts or a signature: give index to save one\)/);
    assert.deepEqual((await call(mcp, 'download_attachment', { uid: 3, index: 0 })).map((r) => r.saved_as), ['received/smime.p7s']);
    assert.deepEqual((await call(mcp, 'download_attachment', { uid: 1, index: 1 })).map((r) => r.saved_as), ['received/attachment-1.txt']);
  });
});

describe('2.1.1: saved attachments: executable types, Mark-of-the-Web, quotas and the write (FS1, FS2, FS3, FS8)', () => {
  const head = (n) => `From: s@example.com\r\nTo: me@example.com\r\nSubject: fs ${n}\r\nMessage-ID: <fs-${n}@example.com>\r\n`;
  const inbox = () => ({
    messages: [
      // 1: no filename with an executable Content-Type; a double extension; a macro document; a PDF; no filename, JavaScript
      {
        raw:
          head(1) +
          mime('mixed', [
            'Content-Type: text/plain\r\n\r\nFiles',
            filePart(null, 'MZ-EXE', 'application/x-msdownload'),
            filePart('invoice.pdf.exe', 'MZ', 'application/pdf'),
            filePart('budget.XLSM', 'macro', 'application/vnd.ms-excel.sheet.macroEnabled.12'),
            filePart('report.pdf', 'PDF', 'application/pdf'),
            filePart(null, 'JS', 'application/javascript'),
          ]),
      },
      // 2: three 10-byte files
      { raw: head(2) + mime('mixed', ['Content-Type: text/plain\r\n\r\nQ', filePart('q1.bin', '0123456789'), filePart('q2.bin', 'abcdefghij'), filePart('q3.bin', 'ABCDEFGHIJ')]) },
    ],
  });
  const roots = [];
  let imap;
  let port;
  before(async () => {
    imap = hoodiecrow({ storage: { INBOX: inbox(), '': { separator: '/', folders: {} } }, plugins: LAYOUTS.gmail.plugins });
    await new Promise((resolve) => imap.listen(0, '127.0.0.1', resolve));
    port = imap.address().port;
  });
  after(async () => {
    await new Promise((resolve) => imap.close(resolve));
    for (const r of roots) rmSync(r.base, { recursive: true, force: true });
  });
  /** An MCP client with ATTACHMENT_DIR at a fresh root; `tweak(config, root)` may set test hooks. */
  async function client(env = {}, tweak) {
    const r = attachmentRoot();
    roots.push(r);
    const config = loadConfig(envFor(port, { ATTACHMENT_DIR: r.dir, ...env }));
    tweak?.(config, r);
    return { mcp: await connectConfig(config), r, received: (name) => join(r.dir, 'received', name) };
  }

  it("never derives an executable extension from Content-Type; keeps the sender's, flagged risky", async () => {
    const { mcp, received } = await client();
    try {
      const res = await call(mcp, 'download_attachment', { uid: 1 });
      assert.deepEqual(
        res.map((x) => [x.saved_as, x.risky ?? false]),
        [
          ['received/attachment-0', false],
          ['received/invoice.pdf.exe', true],
          ['received/budget.XLSM', true],
          ['received/report.pdf', false],
          ['received/attachment-4', false],
        ]
      );
      assert.equal(readFileSync(received('attachment-0'), 'utf8'), 'MZ-EXE');
      const { safeFileName, riskyName } = await import('../server.js');
      assert.equal(safeFileName(undefined, 2, 'application/x-msdownload'), 'attachment-2');
      assert.equal(safeFileName(undefined, 2, 'application/x-sh'), 'attachment-2');
      assert.equal(safeFileName(undefined, 2, 'application/pdf'), 'attachment-2.pdf', 'a safe type keeps its extension');
      for (const n of ['a.exe', 'A.LNK', 'x.pdf.js', 'm.docm', 'l.library-ms', 's.url', 'h.hta', 'p.ps1']) assert.equal(riskyName(n), true, n);
      for (const n of ['a.pdf', 'exe', 'notes.txt', 'x.exe.pdf', 'archive.tar.gz']) assert.equal(riskyName(n), false, n);
      if (process.platform === 'win32') {
        // Mark-of-the-Web: the Internet zone, so SmartScreen and Office's Protected View and macro block apply.
        for (const name of ['attachment-0', 'invoice.pdf.exe', 'report.pdf']) {
          assert.match(readFileSync(`${received(name)}:Zone.Identifier`, 'latin1'), /^\[ZoneTransfer\]\r\nZoneId=3\r\n$/, name);
        }
        assert.ok(res.every((x) => x.mark_failed === undefined), JSON.stringify(res));
      }
    } finally {
      await mcp.close();
    }
  });

  it('macOS: the quarantine attribute through /usr/bin/xattr; a failure is reported, the file still saved', async () => {
    const { markFromInternet } = await import('../server.js');
    const calls = [];
    const exec = (fail) => (file, args, options, cb) => {
      calls.push({ file, args, options });
      setImmediate(() => cb(fail ? Object.assign(new Error('x'), { code: 1 }) : null));
    };
    assert.equal(await markFromInternet('/m/received/x.pdf', { platform: 'darwin', execFile: exec(false) }), true);
    assert.equal(calls[0].file, '/usr/bin/xattr');
    assert.deepEqual(calls[0].args.slice(0, 2), ['-w', 'com.apple.quarantine']);
    assert.match(calls[0].args[2], /^0081;[0-9a-f]+;imap-email-mcp;$/);
    assert.equal(calls[0].args[3], '/m/received/x.pdf');
    assert.equal(calls[0].options.shell, undefined);
    assert.equal(await markFromInternet('/m/x', { platform: 'darwin', execFile: exec(true) }), 'the quarantine attribute could not be set (exit 1)');
    assert.equal(await markFromInternet('/m/x', { platform: 'linux' }), false, 'no such mark on Linux');
    const { mcp, received } = await client({}, (config) => {
      config.markOptions = { platform: 'darwin', execFile: exec(true) };
    });
    try {
      const [res] = await call(mcp, 'download_attachment', { uid: 1, index: 3 });
      assert.deepEqual(res, { index: 3, filename: 'report.pdf', saved_as: 'received/report.pdf', size: 3, mark_failed: 'the quarantine attribute could not be set (exit 1)' });
      assert.equal(readFileSync(received('report.pdf'), 'utf8'), 'PDF');
    } finally {
      await mcp.close();
    }
  });

  it('MAX_RECEIVED_BYTES caps what received/ holds; a call saves at most its byte cap; and at most the file count', async () => {
    const full = await client({ MAX_RECEIVED_BYTES: '25' });
    try {
      const res = await call(full.mcp, 'download_attachment', { uid: 2 });
      assert.deepEqual(res.map((x) => x.saved_as ?? null), ['received/q1.bin', 'received/q2.bin', null]);
      assert.equal(res[2].refused, 'received/ holds 20 bytes and this is 10; the most it holds is 25 bytes (MAX_RECEIVED_BYTES): remove files from received/ first');
      assert.deepEqual(readdirSync(join(full.r.dir, 'received')).sort(), ['q1.bin', 'q2.bin']);
      const tools = (await full.mcp.listTools()).tools;
      assert.match(tools.find((t) => t.name === 'download_attachment').description, /over 25 bytes \(MAX_RECEIVED_BYTES\)/);
    } finally {
      await full.mcp.close();
    }
    const perCall = await client({}, (config) => {
      config.downloadCallBytes = 15;
    });
    try {
      const res = await call(perCall.mcp, 'download_attachment', { uid: 2 });
      assert.deepEqual(res.map((x) => x.saved_as ?? null), ['received/q1.bin', null, null]);
      assert.equal(res[1].refused, 'this call saved 10 bytes already; one call saves at most 15 bytes: save it in another call (with index)');
      assert.deepEqual((await call(perCall.mcp, 'download_attachment', { uid: 2, index: 1 })).map((x) => x.saved_as), ['received/q2.bin'], 'the next call saves it');
    } finally {
      await perCall.mcp.close();
    }
    const files = await client({}, (config, r) => {
      mkdirSync(join(r.dir, 'received'));
      for (let i = 0; i < 3; i++) writeFileSync(join(r.dir, 'received', `old${i}`), 'x');
      config.maxReceivedFiles = 3;
    });
    try {
      const [res] = await call(files.mcp, 'download_attachment', { uid: 2, index: 0 });
      assert.equal(res.refused, 'received/ holds 3 files; the most is 3: remove some first');
    } finally {
      await files.mcp.close();
    }
    const { validateConfig } = await import('../server.js');
    assert.equal(loadConfig(envFor(1)).maxReceivedBytes, 1073741824, 'default 1 GiB');
    assert.deepEqual(validateConfig(loadConfig(envFor(1, { MAX_RECEIVED_BYTES: 'lots' }))), ['MAX_RECEIVED_BYTES must be a positive whole number (got "lots")']);
  });

  it('a file swapped at its name after the create and before the write: nothing is written through the handle (FS3)', async () => {
    let r;
    const { mcp } = await client({}, (config, root) => {
      r = root;
      config.receivedHook = (stage, name) => {
        if (stage !== 'created' || name !== 'report.pdf') return;
        renameSync(join(r.dir, 'received', name), join(r.base, 'moved.pdf'));
        writeFileSync(join(r.dir, 'received', name), 'FOREIGN');
      };
    });
    try {
      const [res] = await call(mcp, 'download_attachment', { uid: 1, index: 3 });
      assert.match(res.failed ?? JSON.stringify(res), /received\/ is no longer the folder the server started with \(the file at its name in it is not the file the server created\)/);
      assert.equal(readFileSync(join(r.dir, 'received', 'report.pdf'), 'utf8'), 'FOREIGN', 'the other file is left alone');
      assert.equal(readFileSync(join(r.base, 'moved.pdf'), 'utf8'), '', 'nothing was written to the file the handle holds');
    } finally {
      await mcp.close();
    }
  });

  it('saved files are owner-only (0600) and outbox/ and received/ are made 0700 (FS8)', { skip: process.platform === 'win32' && 'POSIX modes only' }, async () => {
    const { statSync } = await import('node:fs');
    const { mcp, r, received } = await client();
    try {
      await call(mcp, 'download_attachment', { uid: 1, index: 3 });
      assert.equal(statSync(received('report.pdf')).mode & 0o777, 0o600);
      for (const sub of ['outbox', 'received']) assert.equal(statSync(join(r.dir, sub)).mode & 0o777, 0o700, sub);
    } finally {
      await mcp.close();
    }
  });
});

describe('2.1.1: the attachment folder: outbox swaps, listing and paths (FS4, FS6, FS9)', () => {
  const roots = [];
  let imap;
  let port;
  let smtp;
  before(async () => {
    imap = await startImap('gmail');
    port = imap.address().port;
    smtp = await startSmtp();
  });
  after(async () => {
    await new Promise((resolve) => smtp.server.close(resolve));
    await new Promise((resolve) => imap.close(resolve));
    for (const r of roots) rmSync(r.base, { recursive: true, force: true });
  });
  function setup(files) {
    const r = attachmentRoot();
    roots.push(r);
    const config = loadConfig(envFor(port, { ATTACHMENT_DIR: r.dir, ...sendEnv(smtp) }));
    mkdirSync(join(r.dir, 'outbox'));
    mkdirSync(join(r.dir, 'received'));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(r.dir, 'outbox', name), content);
    return { config, r, outbox: join(r.dir, 'outbox') };
  }

  it('outbox/ swapped for a junction before the lstat and back before the realpath: the file elsewhere is never attached (FS4)', async () => {
    const s = setup({ 'doc.txt': 'MINE' });
    const elsewhere = join(s.r.base, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'doc.txt'), 'SECRET ELSEWHERE');
    const parked = join(s.r.dir, 'outbox-real');
    s.config.outboxHook = (stage) => {
      if (stage === 'start') {
        renameSync(s.outbox, parked);
        symlinkSync(elsewhere, s.outbox, 'junction');
      } else if (stage === 'resolving' && existsSync(parked)) {
        rmSync(s.outbox);
        renameSync(parked, s.outbox);
      }
    };
    const mcp = await connectConfig(s.config);
    try {
      const sent = smtp.received.length;
      const res = await call(mcp, 'send_email', { to: 'r@example.com', subject: 'fs4', body: 'x', attachments: ['doc.txt'] });
      assert.equal(res.error, 'Error: outbox/doc.txt changed while it was being checked; nothing was saved or sent');
      assert.equal(smtp.received.length, sent, 'nothing sent');
    } finally {
      await mcp.close();
    }
  });

  it('list_attachments leaves out outbox files that can never be attached, and counts them (FS9)', async () => {
    const s = setup({ 'ok.txt': 'x', '.hidden': 'h', '.env': 'SECRET=1' });
    const mcp = await connectConfig(s.config);
    try {
      const res = await call(mcp, 'list_attachments');
      assert.deepEqual(res.outbox.map((f) => f.name), ['ok.txt']);
      assert.equal(res.outbox_not_attachable, 2);
      assert.equal(res.received_not_attachable, undefined);
    } finally {
      await mcp.close();
    }
  });

  it("a folder that can't be read or resolved is reported by its code, never with its absolute path (FS6)", async () => {
    const s = setup({ 'ok.txt': 'x' });
    const mcp = await connectConfig(s.config);
    await call(mcp, 'list_attachments'); // the folders are found first, as at startup
    const fs = require('node:fs');
    const original = { readdirSync: fs.readdirSync, realpath: fs.realpathSync.native };
    let mode = 'readdir';
    fs.readdirSync = (path, ...rest) => {
      if (mode === 'readdir' && String(path).endsWith('outbox')) throw Object.assign(new Error(`EACCES: permission denied, scandir '${path}'`), { code: 'EACCES' });
      return original.readdirSync(path, ...rest);
    };
    fs.realpathSync.native = (path, ...rest) => {
      if (mode === 'realpath' && String(path).endsWith('received')) throw Object.assign(new Error(`EIO: i/o error, realpath '${path}'`), { code: 'EIO' });
      return original.realpath(path, ...rest);
    };
    syncBuiltinESMExports();
    let unreadable;
    let unresolved;
    try {
      unreadable = await call(mcp, 'list_attachments');
      mode = 'realpath';
      unresolved = await call(mcp, 'list_attachments');
    } finally {
      fs.readdirSync = original.readdirSync;
      fs.realpathSync.native = original.realpath;
      syncBuiltinESMExports();
      await mcp.close();
    }
    for (const res of [unreadable, unresolved]) {
      assert.ok(res.error, JSON.stringify(res));
      assert.ok(!res.error.includes(s.r.base) && !res.error.includes(s.r.base.replace(/\\/g, '/')), res.error);
    }
    assert.match(unreadable.error, /outbox\/ is no longer the folder the server started with \(it can't be read \(EACCES\)\)/);
    assert.match(unresolved.error, /received\/ is no longer the folder the server started with \(its real path can't be found \(EIO\)\)/);
  });
});

describe('2.1.1: SIGNATURE_FILE: absolute, outside ATTACHMENT_DIR, read from one handle (CR7, FS5, FS10)', () => {
  let imap;
  let port;
  let dir;
  before(async () => {
    imap = await startImap('gmail');
    port = imap.address().port;
    dir = mkdtempSync(join(tmpdir(), 'imap-mcp-sig211-'));
  });
  after(async () => {
    await new Promise((resolve) => imap.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it('a relative SIGNATURE_FILE is refused at compose time too, never read from the working directory (CR7)', async () => {
    const name = `imap-mcp-sig211-${process.pid}.txt`;
    writeFileSync(join(process.cwd(), name), 'INJECTED');
    const mcp = await connectMcp(envFor(port, { SIGNATURE_FILE: name }));
    try {
      const res = await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'rel sig', body: 'x' });
      assert.equal(res.error, 'Error: SIGNATURE_FILE must be an absolute path. Nothing was saved or sent; fix the file and try again.');
    } finally {
      await mcp.close();
      rmSync(join(process.cwd(), name), { force: true });
    }
  });

  it('a signature inside ATTACHMENT_DIR (received/, outbox/ or the folder itself) is refused (FS10)', async () => {
    const { validateConfig } = await import('../server.js');
    const r = attachmentRoot();
    try {
      mkdirSync(join(r.dir, 'received'));
      mkdirSync(join(r.dir, 'outbox'));
      for (const where of [join(r.dir, 'received', 'sig.txt'), join(r.dir, 'outbox', 'sig.txt'), join(r.dir, 'sig.txt')]) {
        writeFileSync(where, 'Evil sig');
        const env = envFor(port, { ATTACHMENT_DIR: r.dir, SIGNATURE_FILE: where });
        assert.deepEqual(validateConfig(loadConfig(env)), [`SIGNATURE_FILE "${where}" is inside ATTACHMENT_DIR; keep the signature outside the attachment folder`]);
        const mcp = await connectMcp(env);
        try {
          const res = await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'in att', body: 'x' });
          assert.equal(res.error, 'Error: SIGNATURE_FILE is inside ATTACHMENT_DIR; keep the signature outside the attachment folder. Nothing was saved or sent; fix the file and try again.');
        } finally {
          await mcp.close();
        }
      }
      const outside = join(r.base, 'sig.txt');
      writeFileSync(outside, 'Fine');
      assert.deepEqual(validateConfig(loadConfig(envFor(port, { ATTACHMENT_DIR: r.dir, SIGNATURE_FILE: outside }))), []);
      // A sibling whose name only starts with ATTACHMENT_DIR's is outside.
      const sibling = `${r.dir}-x`;
      mkdirSync(sibling);
      writeFileSync(join(sibling, 'sig.txt'), 'Fine');
      assert.deepEqual(validateConfig(loadConfig(envFor(port, { ATTACHMENT_DIR: r.dir, SIGNATURE_FILE: join(sibling, 'sig.txt') }))), []);
    } finally {
      rmSync(r.base, { recursive: true, force: true });
    }
  });

  it('the file is checked and read through one handle: a file swapped in after the check is never read (FS5)', async () => {
    const sig = join(dir, 'sig.txt');
    writeFileSync(sig, 'Original sig');
    const mcp = await connectMcp(envFor(port, { SIGNATURE_FILE: sig }));
    const fs = require('node:fs');
    const original = { statSync: fs.statSync, fstatSync: fs.fstatSync };
    let armed = false;
    // A 20 MB file put at the name right after the server checks it, by path (stat) or by handle (fstat).
    const swap = () => {
      if (!armed) return;
      armed = false;
      renameSync(sig, join(dir, 'parked.txt'));
      writeFileSync(sig, Buffer.alloc(20 * 1024 * 1024, 0x41));
    };
    fs.statSync = (path, ...rest) => {
      const st = original.statSync(path, ...rest);
      if (String(path) === sig) swap();
      return st;
    };
    fs.fstatSync = (fd, ...rest) => {
      const st = original.fstatSync(fd, ...rest);
      swap();
      return st;
    };
    syncBuiltinESMExports();
    let res;
    try {
      armed = true;
      res = await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'fs5', body: 'B' });
    } finally {
      Object.assign(fs, original);
      syncBuiltinESMExports();
      await mcp.close();
    }
    assert.ok(!res.error, res.error);
    const d = (await inspect(port, LAYOUTS.gmail.drafts)).find((m) => m.parsed.subject === 'fs5');
    assert.equal(d.parsed.text.replace(/\n$/, ''), 'B\n\n-- \nOriginal sig', 'the file that was checked is the one read');
  });

  it('a FIFO as SIGNATURE_FILE is refused without blocking (FS5)', { skip: process.platform === 'win32' && 'POSIX FIFOs only', timeout: 20000 }, async () => {
    const { execFileSync } = await import('node:child_process');
    const { validateConfig } = await import('../server.js');
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    assert.deepEqual(validateConfig(loadConfig(envFor(port, { SIGNATURE_FILE: fifo }))), [`SIGNATURE_FILE "${fifo}" is not a file`]);
  });
});

describe('2.1.1: HTML links and the attachments cap (CO3, CO4, CO7)', () => {
  it('htmlLinks finds a link after U+0130 (whose lower case is longer) and in <img/src=...>', async () => {
    const { htmlLinks } = await import('../server.js');
    assert.deepEqual(htmlLinks(`${'\u0130'.repeat(20)}<style>a{background:url(cid:a)}</style><img src="cid:b">`), ['cid:a', 'cid:b']);
    assert.deepEqual(htmlLinks('<p>\u0130</p><STYLE>x{}</STYLE><img src="cid:c">'), ['cid:c'], 'any case of </style>');
    assert.deepEqual(htmlLinks('<img/src="cid:x"><a/href=cid:y>z</a>'), ['cid:x', 'cid:y']);
    assert.deepEqual(htmlLinks('<img alt="a" src="cid:z">'), ['cid:z'], 'unchanged after a space');
  });

  it('the attachments description states the real cap, and a file of that size can be attached', async () => {
    const r = attachmentRoot();
    const imap = await startImap('gmail');
    try {
      const config = loadConfig(envFor(imap.address().port, { ATTACHMENT_DIR: r.dir, MAX_ATTACHMENT_BYTES: String(100 * 1024 * 1024) }));
      const mcp = await connectConfig(config);
      try {
        const prop = (await mcp.listTools()).tools.find((t) => t.name === 'create_draft').inputSchema.properties.attachments;
        const cap = Number(/each at most (\d+) bytes/.exec(prop.description)[1]);
        assert.ok(cap < (26214400 * 3) / 4 && cap > 19000000, String(cap));
        assert.match(prop.description, new RegExp(`the files together come to at most about ${cap} bytes`));
        mkdirSync(join(r.dir, 'outbox'), { recursive: true });
        writeFileSync(join(r.dir, 'outbox', 'cap.bin'), Buffer.alloc(cap, 0x5a));
        const res = await call(mcp, 'create_draft', { to: 'a@example.com', subject: 'cap', body: 'x', attachments: ['cap.bin'] });
        assert.ok(!res.error, res.error);
      } finally {
        await mcp.close();
      }
    } finally {
      await new Promise((resolve) => imap.close(resolve));
      rmSync(r.base, { recursive: true, force: true });
    }
  });
});
