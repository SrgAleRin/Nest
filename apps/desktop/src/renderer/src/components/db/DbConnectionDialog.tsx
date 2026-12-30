import { useEffect, useId, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { DbConnection, DbKind, NestClient } from '@nest/shared';
import { errorCode, errorMessage } from '../../utils';
import { kindBadge } from './SchemaSidebar';

export interface DbConnectionDialogProps {
  client: NestClient;
  connection: DbConnection | null;
  /** Prefills a new connection from an existing one; ignored when editing. */
  duplicateFrom?: DbConnection | null;
  onSaved: (connection: DbConnection, secretChanged?: boolean) => void;
  onClose: () => void;
}

interface ParsedConnectionUrl {
  kind: DbKind;
  host: string;
  /** `null` when the URL had no `:port`; the dialog then uses the dialect's default. */
  port: number | null;
  username: string;
  password: string | null;
  database: string | null;
}

const KINDS: readonly DbKind[] = ['postgres', 'mysql', 'mssql'];
const KIND_NAMES: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL / MariaDB',
  mssql: 'MSSQL',
};
const PRODUCT_NAMES: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  mssql: 'MSSQL',
};
const DEFAULT_PORTS: Record<DbKind, number> = { postgres: 5432, mysql: 3306, mssql: 1433 };
const URL_SCHEMES: Record<string, DbKind> = {
  postgres: 'postgres',
  postgresql: 'postgres',
  mysql: 'mysql',
  mariadb: 'mysql',
  mssql: 'mssql',
  sqlserver: 'mssql',
};

function decodeUrlPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parsePort(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Splits `postgres://user:pass@host:5432/db` (and the mysql://… / mssql://…
 * forms) into the fields of the dialog. `null` when the text is not a URL of a
 * supported dialect.
 */
export function parseConnectionUrl(input: string): ParsedConnectionUrl | null {
  const match = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(input.trim());
  if (match === null) return null;
  const scheme = (match[1] ?? '').toLowerCase();
  const kind = URL_SCHEMES[scheme];
  if (kind === undefined) return null;
  let rest = match[2] ?? '';
  const cut = rest.search(/[?#]/);
  if (cut !== -1) rest = rest.slice(0, cut);
  const slash = rest.indexOf('/');
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const database = slash === -1 ? '' : rest.slice(slash + 1);
  if (authority === '') return null;
  const at = authority.lastIndexOf('@');
  const credentials = at === -1 ? '' : authority.slice(0, at);
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  let host = hostPort;
  let port: number | null = null;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close !== -1) {
      host = hostPort.slice(0, close + 1);
      const tail = hostPort.slice(close + 1);
      if (tail.startsWith(':')) port = parsePort(tail.slice(1));
    }
  } else {
    const colon = hostPort.lastIndexOf(':');
    if (colon !== -1) {
      host = hostPort.slice(0, colon);
      port = parsePort(hostPort.slice(colon + 1));
    }
  }
  if (host === '') return null;
  const colonInCredentials = credentials.indexOf(':');
  const rawUser =
    colonInCredentials === -1 ? credentials : credentials.slice(0, colonInCredentials);
  const rawPassword = colonInCredentials === -1 ? '' : credentials.slice(colonInCredentials + 1);
  return {
    kind,
    host,
    port,
    username: decodeUrlPart(rawUser),
    password: colonInCredentials === -1 ? null : decodeUrlPart(rawPassword),
    database: database === '' ? null : decodeUrlPart(database),
  };
}

/** What `db.connections.save` receives for the password field. */
export function passwordPayload(password: string, cleared: boolean): string | null | undefined {
  if (cleared) return null;
  if (password === '') return undefined;
  return password;
}

/** True when the dialog still describes the saved endpoint, so the stored secret may be reused. */
export function savedEndpointMatches(
  connection: DbConnection,
  form: {
    kind: DbKind;
    host: string;
    port: number;
    username: string;
    ssl: boolean;
    allowSelfSigned: boolean;
  },
): boolean {
  return (
    connection.kind === form.kind &&
    connection.host === form.host.trim() &&
    connection.port === form.port &&
    connection.username === form.username.trim() &&
    connection.ssl === form.ssl &&
    connection.allowSelfSigned === form.allowSelfSigned
  );
}

/** `PostgreSQL 16.2` for a bare version, the driver's own text when it names the product. */
export function connectionTestLabel(kind: DbKind, serverVersion: string | null): string {
  const product = PRODUCT_NAMES[kind];
  const version = serverVersion?.trim() ?? '';
  if (version === '') return `${product} connection OK`;
  return /^\d/.test(version) ? `${product} ${version}` : version;
}

function Field({ label, children }: { label: ReactNode; children: ReactNode }): ReactElement {
  return (
    <div className="db-field">
      <span className="db-field-label">{label}</span>
      {children}
    </div>
  );
}

interface TestOutcome {
  ok: boolean;
  title: string;
  message: string;
  code: string | null;
}

/**
 * New/edit connection dialog: dialect segment control, URL paste with `Fill`,
 * the endpoint fields, SSL and read-only switches, `Test connection` and `Save`.
 */
export function DbConnectionDialog({
  client,
  connection,
  duplicateFrom = null,
  onSaved,
  onClose,
}: DbConnectionDialogProps): ReactElement {
  const titleId = useId();
  const template = connection ?? duplicateFrom;
  const initialName =
    connection === null && duplicateFrom !== null
      ? `${duplicateFrom.name} copy`
      : (connection?.name ?? '');
  const [kind, setKind] = useState<DbKind>(template?.kind ?? 'postgres');
  const [url, setUrl] = useState('');
  const [name, setName] = useState(initialName);
  const [host, setHost] = useState(template?.host ?? 'localhost');
  const [port, setPort] = useState(String(template?.port ?? DEFAULT_PORTS.postgres));
  const [database, setDatabase] = useState(template?.defaultDatabase ?? '');
  const [username, setUsername] = useState(template?.username ?? '');
  const [password, setPassword] = useState('');
  const [passwordCleared, setPasswordCleared] = useState(false);
  const [ssl, setSsl] = useState(template?.ssl ?? false);
  const [allowSelfSigned, setAllowSelfSigned] = useState(template?.allowSelfSigned ?? false);
  const [readOnly, setReadOnly] = useState(template?.readOnly ?? false);
  const [testing, setTesting] = useState(false);
  const [testOutcome, setTestOutcome] = useState<TestOutcome | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCodeText, setErrorCodeText] = useState<string | null>(null);
  const hasStoredSecret = connection?.hasSecret === true;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  function changeKind(next: DbKind): void {
    setKind(next);
    setPort((current) =>
      current === '' || current === String(DEFAULT_PORTS[kind])
        ? String(DEFAULT_PORTS[next])
        : current,
    );
    setTestOutcome(null);
  }

  function applyUrl(): void {
    const parsed = parseConnectionUrl(url);
    if (parsed === null) {
      setError('Could not parse that URL: use postgres://, mysql:// or mssql://');
      setErrorCodeText(null);
      return;
    }
    setError(null);
    setErrorCodeText(null);
    setKind(parsed.kind);
    setHost(parsed.host);
    setPort(String(parsed.port ?? DEFAULT_PORTS[parsed.kind]));
    if (parsed.username !== '') setUsername(parsed.username);
    if (parsed.password !== null) {
      setPassword(parsed.password);
      setPasswordCleared(false);
    }
    if (parsed.database !== null) setDatabase(parsed.database);
    setTestOutcome(null);
  }

  function fieldError(requireName: boolean): string | null {
    if (requireName && name.trim() === '') return 'Name is required';
    if (host.trim() === '') return 'Host is required';
    if (username.trim() === '') return 'User is required';
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return 'Port must be a whole number between 1 and 65535';
    }
    return null;
  }

  async function handleTest(): Promise<void> {
    const invalid = fieldError(false);
    if (invalid !== null) {
      setTestOutcome({ ok: false, title: 'Connection failed', message: invalid, code: null });
      return;
    }
    setTesting(true);
    setTestOutcome(null);
    try {
      const passwordValue = passwordPayload(password, passwordCleared);
      // Editing a saved connection whose form still points at the saved server with an empty, not
      // cleared password field means "keep the stored secret": ask main to test with it. A typed or
      // cleared password wins, and an edited endpoint never reuses the saved secret.
      const secretExtra =
        connection !== null &&
        connection.hasSecret &&
        passwordValue === undefined &&
        savedEndpointMatches(connection, {
          kind,
          host,
          port: Number(port),
          username,
          ssl,
          allowSelfSigned,
        })
          ? { id: connection.id }
          : passwordValue !== undefined && passwordValue !== null
            ? { password: passwordValue }
            : {};
      const result = await client.invoke('db.test', {
        kind,
        host: host.trim(),
        port: Number(port),
        username: username.trim(),
        database: database.trim() === '' ? null : database.trim(),
        ssl,
        allowSelfSigned,
        ...secretExtra,
      });
      setTestOutcome({
        ok: true,
        title: 'Connected',
        message: connectionTestLabel(kind, result.serverVersion),
        code: null,
      });
    } catch (testError) {
      setTestOutcome({
        ok: false,
        title: 'Connection failed',
        message: errorMessage(testError),
        code: errorCode(testError) || null,
      });
    } finally {
      setTesting(false);
    }
  }

  async function handleSave(): Promise<void> {
    const invalid = fieldError(true);
    if (invalid !== null) {
      setError(invalid);
      setErrorCodeText(null);
      return;
    }
    setSaving(true);
    setError(null);
    setErrorCodeText(null);
    const base = {
      ...(connection === null ? {} : { id: connection.id }),
      name: name.trim(),
      kind,
      host: host.trim(),
      port: Number(port),
      username: username.trim(),
      defaultDatabase: database.trim() === '' ? null : database.trim(),
      ssl,
      allowSelfSigned,
      readOnly,
    };
    const passwordValue = passwordPayload(password, passwordCleared);
    try {
      const saved = await client.invoke(
        'db.connections.save',
        passwordValue === undefined ? base : { ...base, password: passwordValue },
      );
      setError(null);
      setErrorCodeText(null);
      onSaved(saved, passwordValue !== undefined);
    } catch (saveError) {
      const code = errorCode(saveError) || null;
      if (code === 'db_secret_unavailable' && password !== '') {
        // The password cannot be stored on this machine: clear the field so the next
        // Save keeps the connection without one.
        setPassword('');
      }
      setError(errorMessage(saveError));
      setErrorCodeText(code);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal db-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="db-connection-dialog"
      >
        <div className="db-dialog-head">
          <h2 className="db-dialog-title" id={titleId}>
            {connection === null ? 'New connection' : 'Edit connection'}
          </h2>
          <button type="button" className="db-dialog-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="db-dialog-body">
          <div className="db-seg" role="group" aria-label="Database kind">
            {KINDS.map((option) => (
              <button
                key={option}
                type="button"
                className={`db-seg-btn${kind === option ? ' db-seg-btn-on' : ''}`}
                aria-pressed={kind === option}
                onClick={() => changeKind(option)}
              >
                <span className={`db-kind db-kind-${option}`}>{kindBadge(option)}</span>
                {KIND_NAMES[option]}
              </button>
            ))}
          </div>
          <Field
            label={
              <>
                <span>Connection URL</span>{' '}
                <span className="db-field-hint">— paste to fill the fields</span>
              </>
            }
          >
            <div className="db-field-row">
              <input
                className="db-input db-input-mono"
                aria-label="Connection URL"
                value={url}
                placeholder="postgres://user:password@host:5432/database"
                onChange={(event) => setUrl(event.target.value)}
              />
              <button type="button" className="btn btn-sm btn-secondary" onClick={applyUrl}>
                Fill
              </button>
            </div>
          </Field>
          <div className="db-field-row-lg">
            <Field label="Name">
              <input
                className="db-input"
                aria-label="Name"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label="Database">
              <input
                className="db-input db-input-mono"
                aria-label="Database"
                value={database}
                placeholder="default database"
                onChange={(event) => setDatabase(event.target.value)}
              />
            </Field>
          </div>
          <div className="db-field-row-lg">
            <Field label="Host">
              <input
                className="db-input db-input-mono"
                aria-label="Host"
                value={host}
                onChange={(event) => setHost(event.target.value)}
              />
            </Field>
            <Field label="Port">
              <input
                className="db-input db-input-mono db-input-port"
                aria-label="Port"
                inputMode="numeric"
                value={port}
                onChange={(event) => setPort(event.target.value)}
              />
            </Field>
            <Field label="User">
              <input
                className="db-input db-input-mono"
                aria-label="User"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
            </Field>
          </div>
          <Field
            label={
              <span className="db-field-label-row">
                <span>Password</span>
                {hasStoredSecret ? (
                  <button
                    type="button"
                    className="db-link-btn"
                    onClick={() => {
                      setPasswordCleared((cleared) => !cleared);
                      setPassword('');
                    }}
                  >
                    {passwordCleared ? 'Keep saved password' : 'Clear'}
                  </button>
                ) : null}
              </span>
            }
          >
            <input
              className="db-input db-input-mono"
              type="password"
              aria-label="Password"
              autoComplete="off"
              disabled={passwordCleared}
              value={password}
              placeholder={
                hasStoredSecret ? (passwordCleared ? 'cleared on save' : 'unchanged') : ''
              }
              onChange={(event) => {
                setPassword(event.target.value);
                setPasswordCleared(false);
              }}
            />
            <span className="db-field-hint">
              Never written to logs or events. Leave empty to keep the saved password.
            </span>
          </Field>
          <div className="db-checks">
            <label className="db-check">
              <input
                type="checkbox"
                className="db-check-box"
                checked={ssl}
                onChange={(event) => setSsl(event.target.checked)}
              />
              Require SSL
            </label>
            <label className="db-check" title={!ssl ? 'Enable Require SSL first' : undefined}>
              <input
                type="checkbox"
                className="db-check-box"
                checked={allowSelfSigned}
                disabled={!ssl}
                onChange={(event) => setAllowSelfSigned(event.target.checked)}
              />
              Allow self-signed certificate
            </label>
            <label className="db-check">
              <input
                type="checkbox"
                className="db-check-box"
                checked={readOnly}
                onChange={(event) => setReadOnly(event.target.checked)}
              />
              Read-only session
            </label>
          </div>
          {kind === 'mssql' ? (
            <p className="db-checks-hint">
              SQL Server always encrypts the connection. Require SSL turns on certificate
              validation; leaving it off encrypts without validating the certificate. Allow
              self-signed certificate accepts a certificate that fails validation.
            </p>
          ) : null}
          {testOutcome !== null ? (
            <div
              className={`db-test-box ${testOutcome.ok ? 'db-test-box-ok' : 'db-test-box-err'}`}
              role="status"
            >
              <div className="db-test-line1">
                <span aria-hidden="true">{testOutcome.ok ? '✓' : '✕'}</span>
                {testOutcome.title}
                {testOutcome.code !== null ? (
                  <span className="db-err-code">{testOutcome.code}</span>
                ) : null}
              </div>
              <div className="db-test-line2">{testOutcome.message}</div>
            </div>
          ) : null}
          {error !== null ? (
            <div className="db-dialog-error" role="alert">
              {error}
              {errorCodeText !== null ? <span className="db-err-code">{errorCodeText}</span> : null}
            </div>
          ) : null}
        </div>
        <div className="db-dialog-foot">
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={testing || saving}
            onClick={() => void handleTest()}
          >
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          <span className="db-dialog-spacer" />
          <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? 'Saving…' : connection === null ? 'Save connection' : 'Save changes'}
          </button>
        </div>
      </div>
    </div>
  );
}
