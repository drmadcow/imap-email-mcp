// End-to-end tests: the MCP server runs in-process against a mock IMAP server (hoodiecrow-imap)
// and a capturing SMTP server (smtp-server). Two IMAP layouts are covered:
//   gmail - "/" separator, [Gmail]/... special-use folders, UIDPLUS and MOVE
//   plain - "." separator, INBOX.Drafts/Sent/Trash, no SPECIAL-USE, UIDPLUS or MOVE
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { SMTPServer } from 'smtp-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, loadConfig } from '../server.js';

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

/** A capturing SMTP server. rejectData refuses every message at DATA; onMessage runs before a message is accepted. */
async function startSmtp({ rejectData = false, onMessage } = {}) {
  const received = [];
  const server = new SMTPServer({
    secure: false,
    authOptional: true,
    allowInsecureAuth: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onAuth(auth, session, cb) {
      cb(null, { user: auth.username });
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
  return { server, received, port: server.server.address().port };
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

/**
 * An argument as a failure message shows it: a string JSON-quoted and cut at 80 code points (before escaping);
 * a number, bigint, boolean or undefined as itself; null, arrays, objects, functions and symbols only by kind, since
 * those can carry a user toString that would throw while the message is built.
 */
function showArg(v) {
  if (typeof v === 'string') {
    const chars = [...v];
    return JSON.stringify(chars.length > 80 ? `${chars.slice(0, 80).join('')}...` : v);
  }
  if (v === null) return '<null>';
  if (Array.isArray(v)) return '<array>';
  if (typeof v === 'object' || typeof v === 'function' || typeof v === 'symbol') return `<${typeof v}>`;
  return typeof v === 'bigint' ? `${v}n` : String(v);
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
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
