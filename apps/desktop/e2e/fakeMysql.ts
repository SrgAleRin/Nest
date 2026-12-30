import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/**
 * A tiny MySQL server for the wiki screenshots. The demo repository has no
 * database behind it, so this answers the handful of statements the driver
 * sends — handshake, `SHOW DATABASES`, the `information_schema` lookups of the
 * sidebar and `Describe`, and one paged `SELECT` — with canned rows. The UI in
 * front of it is the real one: the driver, the cursor and the grid all run for
 * real.
 */

const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;

/**
 * Capabilities offered to the client. `CLIENT_DEPRECATE_EOF` and `CLIENT_SSL`
 * stay out on purpose: the fake then answers with EOF packets and never has to
 * terminate TLS.
 */
const SERVER_CAPABILITIES =
  CLIENT_LONG_PASSWORD |
  CLIENT_LONG_FLAG |
  CLIENT_CONNECT_WITH_DB |
  CLIENT_PROTOCOL_41 |
  CLIENT_TRANSACTIONS |
  CLIENT_SECURE_CONNECTION |
  CLIENT_PLUGIN_AUTH;

const STATUS_AUTOCOMMIT = 0x0002;
const CHARSET_UTF8 = 33;
const TYPE_LONGLONG = 0x08;
const TYPE_VAR_STRING = 0xfd;
const TYPE_DATETIME = 0x0c;

type ColumnKind = 'int' | 'text' | 'datetime';
type Cell = string | number | null;

interface Column {
  name: string;
  kind: ColumnKind;
}

function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value, 0);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0, 0);
  return buffer;
}

/** MySQL length-encoded integer. */
function lenenc(value: number): Buffer {
  if (value < 0xfb) return Buffer.from([value]);
  if (value < 0x10000) return Buffer.concat([Buffer.from([0xfc]), u16(value)]);
  if (value < 0x1000000) {
    const buffer = Buffer.alloc(4);
    buffer[0] = 0xfd;
    buffer.writeUIntLE(value, 1, 3);
    return buffer;
  }
  const buffer = Buffer.alloc(9);
  buffer[0] = 0xfe;
  buffer.writeBigUInt64LE(BigInt(value), 1);
  return buffer;
}

/** MySQL length-encoded string. */
function lenencString(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([lenenc(bytes.length), bytes]);
}

function packet(payload: Buffer, sequence: number): Buffer {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = sequence & 0xff;
  return Buffer.concat([header, payload]);
}

function okPayload(): Buffer {
  return Buffer.concat([Buffer.from([0x00]), lenenc(0), lenenc(0), u16(STATUS_AUTOCOMMIT), u16(0)]);
}

function eofPayload(): Buffer {
  return Buffer.concat([Buffer.from([0xfe]), u16(0), u16(STATUS_AUTOCOMMIT)]);
}

function handshakePayload(threadId: number): Buffer {
  const saltOne = Buffer.from('acme1234', 'utf8');
  const saltTwo = Buffer.from('sh0p56789012', 'utf8');
  return Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from('8.0.36-acme-shop\0', 'utf8'),
    u32(threadId),
    saltOne,
    Buffer.from([0x00]),
    u16(SERVER_CAPABILITIES & 0xffff),
    Buffer.from([CHARSET_UTF8]),
    u16(STATUS_AUTOCOMMIT),
    u16((SERVER_CAPABILITIES >>> 16) & 0xffff),
    Buffer.from([21]),
    Buffer.alloc(10, 0),
    saltTwo,
    Buffer.from([0x00]),
    Buffer.from('mysql_native_password\0', 'utf8'),
  ]);
}

function columnPayload(column: Column, table: string): Buffer {
  const type =
    column.kind === 'int'
      ? TYPE_LONGLONG
      : column.kind === 'datetime'
        ? TYPE_DATETIME
        : TYPE_VAR_STRING;
  const decimals = column.kind === 'datetime' ? 0 : 0;
  return Buffer.concat([
    lenencString('def'),
    lenencString('acme_shop'),
    lenencString(table),
    lenencString(table),
    lenencString(column.name),
    lenencString(column.name),
    lenenc(0x0c),
    u16(CHARSET_UTF8),
    u32(column.kind === 'int' ? 20 : 255),
    Buffer.from([type]),
    u16(0),
    Buffer.from([decimals]),
    Buffer.alloc(2, 0),
  ]);
}

function rowPayload(row: Cell[]): Buffer {
  const parts = row.map((cell) =>
    cell === null ? Buffer.from([0xfb]) : lenencString(String(cell)),
  );
  return Buffer.concat(parts);
}

// --- the demo schema --------------------------------------------------------

const DATABASES = ['acme_shop', 'acme_shop_staging', 'analytics'];

const TABLES: Record<string, Array<{ name: string; kind: string }>> = {
  acme_shop: [
    { name: 'customers', kind: 'BASE TABLE' },
    { name: 'order_items', kind: 'BASE TABLE' },
    { name: 'orders', kind: 'BASE TABLE' },
    { name: 'products', kind: 'BASE TABLE' },
    { name: 'v_recent_orders', kind: 'VIEW' },
  ],
  acme_shop_staging: [
    { name: 'orders', kind: 'BASE TABLE' },
    { name: 'products', kind: 'BASE TABLE' },
  ],
  analytics: [{ name: 'daily_revenue', kind: 'VIEW' }],
};

const COLUMN_META: Array<Record<string, Cell>> = [
  {
    column_name: 'id',
    column_type: 'bigint unsigned',
    is_nullable: 'NO',
    column_default: null,
    column_key: 'PRI',
    extra: 'auto_increment',
    column_comment: '',
  },
  {
    column_name: 'customer_id',
    column_type: 'bigint unsigned',
    is_nullable: 'NO',
    column_default: null,
    column_key: 'MUL',
    extra: '',
    column_comment: '',
  },
  {
    column_name: 'status',
    column_type: "enum('paid','pending','refunded')",
    is_nullable: 'NO',
    column_default: 'pending',
    column_key: '',
    extra: '',
    column_comment: 'Fulfilment state',
  },
  {
    column_name: 'total_cents',
    column_type: 'int unsigned',
    is_nullable: 'NO',
    column_default: '0',
    column_key: '',
    extra: '',
    column_comment: 'Order total in cents',
  },
  {
    column_name: 'placed_at',
    column_type: 'datetime',
    is_nullable: 'NO',
    column_default: null,
    column_key: 'MUL',
    extra: '',
    column_comment: '',
  },
  {
    column_name: 'note',
    column_type: 'varchar(255)',
    is_nullable: 'YES',
    column_default: null,
    column_key: '',
    extra: '',
    column_comment: '',
  },
];

const CUSTOMER_MAILS = [
  'anna.berg@example.com',
  'marc.dubois@example.com',
  'li.wei@example.com',
  'sofia.rossi@example.com',
  'jonas.hoffmann@example.com',
  'priya.nair@example.com',
];

const ORDER_STATUS = ['paid', 'paid', 'paid', 'pending', 'paid', 'refunded'];

/** A pageable `orders` result: more rows than one page, so `Load more` shows up. */
const ORDER_SELECT_COLUMNS: Column[] = [
  { name: 'id', kind: 'int' },
  { name: 'email', kind: 'text' },
  { name: 'status', kind: 'text' },
  { name: 'total_cents', kind: 'int' },
];

function orderRows(): Cell[][] {
  const rows: Cell[][] = [];
  for (let index = 0; index < 1_240; index += 1) {
    rows.push([
      10_482 - index,
      CUSTOMER_MAILS[index % CUSTOMER_MAILS.length] ?? null,
      ORDER_STATUS[index % ORDER_STATUS.length] ?? null,
      1_500 + ((index * 137) % 9_000),
    ]);
  }
  return rows;
}

// --- statement routing ------------------------------------------------------

function quoted(sql: string, marker: string): string | null {
  const match = new RegExp(`${marker}\\s*=\\s*'((?:[^']|'')*)'`, 'i').exec(sql);
  return match?.[1]?.replace(/''/g, "'") ?? null;
}

interface Answer {
  columns: Column[];
  rows: Cell[][];
  table: string;
}

function answerFor(sql: string): Answer | null {
  const text = sql.trim();
  if (/^SELECT\s+VERSION\(\)/i.test(text)) {
    return { columns: [{ name: 'v', kind: 'text' }], rows: [['8.0.36-acme-shop']], table: '' };
  }
  if (/^SHOW\s+DATABASES/i.test(text)) {
    return {
      columns: [{ name: 'Database', kind: 'text' }],
      rows: DATABASES.map((name) => [name]),
      table: '',
    };
  }
  if (/information_schema\.tables/i.test(text) && /table_name,\s*table_type/i.test(text)) {
    const schema = quoted(text, 'table_schema') ?? '';
    const tables = TABLES[schema] ?? [];
    return {
      columns: [
        { name: 'table_name', kind: 'text' },
        { name: 'table_type', kind: 'text' },
      ],
      rows: tables.map((table) => [table.name, table.kind]),
      table: '',
    };
  }
  if (/information_schema\.tables/i.test(text) && /table_type,\s*table_comment/i.test(text)) {
    return {
      columns: [
        { name: 'table_type', kind: 'text' },
        { name: 'table_comment', kind: 'text' },
      ],
      rows: [['BASE TABLE', 'One row per customer order']],
      table: '',
    };
  }
  if (/information_schema\.columns/i.test(text)) {
    const columns: Column[] = [
      { name: 'column_name', kind: 'text' },
      { name: 'column_type', kind: 'text' },
      { name: 'is_nullable', kind: 'text' },
      { name: 'column_default', kind: 'text' },
      { name: 'column_key', kind: 'text' },
      { name: 'extra', kind: 'text' },
      { name: 'column_comment', kind: 'text' },
    ];
    return {
      columns,
      rows: COLUMN_META.map((meta) => columns.map((column) => meta[column.name] ?? null)),
      table: '',
    };
  }
  if (/information_schema\.statistics/i.test(text)) {
    return {
      columns: [
        { name: 'index_name', kind: 'text' },
        { name: 'non_unique', kind: 'int' },
        { name: 'column_name', kind: 'text' },
      ],
      rows: [
        ['PRIMARY', 0, 'id'],
        ['idx_orders_customer', 1, 'customer_id'],
        ['idx_orders_placed', 1, 'placed_at'],
      ],
      table: '',
    };
  }
  if (/information_schema\.key_column_usage/i.test(text)) {
    return {
      columns: [
        { name: 'constraint_name', kind: 'text' },
        { name: 'column_name', kind: 'text' },
        { name: 'referenced_table_name', kind: 'text' },
        { name: 'referenced_column_name', kind: 'text' },
      ],
      rows: [['fk_orders_customer', 'customer_id', 'customers', 'id']],
      table: '',
    };
  }
  if (/^\s*(select|with)\b/i.test(text)) {
    return { columns: ORDER_SELECT_COLUMNS, rows: orderRows(), table: 'orders' };
  }
  return null;
}

/** Statements that expect an OK rather than a result set. */
function isCommand(sql: string): boolean {
  return /^\s*(set|use|begin|start|commit|rollback|insert|update|delete)\b/i.test(sql);
}

// --- the server -------------------------------------------------------------

export interface FakeMysql {
  port: number;
  close(): Promise<void>;
}

function serve(socket: Socket, threadId: number): void {
  let buffer = Buffer.alloc(0);
  let greeted = false;

  const write = (payload: Buffer, sequence: number): void => {
    if (!socket.destroyed) socket.write(packet(payload, sequence));
  };

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const length = buffer.readUIntLE(0, 3);
      if (buffer.length < 4 + length) return;
      const sequence = buffer[3] ?? 0;
      const payload = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      if (!greeted) {
        // The client's handshake response is accepted as it is.
        greeted = true;
        write(okPayload(), sequence + 1);
        continue;
      }
      const command = payload[0] ?? 0;
      if (command === 0x01) {
        socket.end();
        return;
      }
      if (command === 0x0e) {
        write(okPayload(), 1);
        continue;
      }
      if (command !== 0x03) {
        write(okPayload(), 1);
        continue;
      }
      const sql = payload.subarray(1).toString('utf8');
      const answer = answerFor(sql);
      if (answer === null) {
        write(okPayload(), 1);
        continue;
      }
      if (isCommand(sql)) {
        write(okPayload(), 1);
        continue;
      }
      let next = 1;
      write(lenenc(answer.columns.length), next);
      next += 1;
      for (const column of answer.columns) {
        write(columnPayload(column, answer.table), next);
        next += 1;
      }
      write(eofPayload(), next);
      next += 1;
      for (const row of answer.rows) {
        write(rowPayload(row), next);
        next = (next + 1) & 0xff;
      }
      write(eofPayload(), next);
    }
  });

  socket.on('error', () => undefined);
  socket.write(packet(handshakePayload(threadId), 0));
}

/**
 * Starts the fake server on a free loopback port (or `port`). `close()` waits
 * for the sockets to end so a spec never leaves a listening handle behind.
 */
export async function startFakeMysql(port = 0): Promise<FakeMysql> {
  let threadId = 41;
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    threadId += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    serve(socket, threadId);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const assigned = (server.address() as AddressInfo).port;
  return {
    port: assigned,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
