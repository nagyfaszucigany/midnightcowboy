import { useCallback, useEffect, useState } from 'react';
import {
  fetchWorkspaceDatabaseStatus,
  fetchWorkspaceDatabaseTables,
  provisionWorkspaceDatabaseRemote,
  runWorkspaceDatabaseQueryRemote,
  type WorkspaceDatabaseQueryResult,
  type WorkspaceDatabaseStatus,
  type WorkspaceDatabaseTableInfo,
} from '../../lib/workspaceApi';


interface DatabasePaneProps {
  workspaceId: string | null;
  onSyncEnvSecrets: (vars: Record<string, string>) => void;
  onOpenSecrets: () => void;
}

export function DatabasePane({
  workspaceId,
  onSyncEnvSecrets,
  onOpenSecrets,
}: DatabasePaneProps) {
  const [status, setStatus] = useState<WorkspaceDatabaseStatus | null>(null);
  const [tables, setTables] = useState<WorkspaceDatabaseTableInfo[]>([]);
  const [target, setTarget] = useState<string>('postgresql');
  const [loading, setLoading] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [runningQuery, setRunningQuery] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [sql, setSql] = useState('SELECT table_name FROM information_schema.tables WHERE table_schema = \'public\';');
  const [queryResult, setQueryResult] = useState<WorkspaceDatabaseQueryResult | null>(null);

  const loadDatabaseState = useCallback(
    async (selectedTarget?: string) => {
      if (!workspaceId) return;
      setLoading(true);
      setError('');
      try {
        const st = await fetchWorkspaceDatabaseStatus(workspaceId);
        setStatus(st);
        const activeTarget = selectedTarget ?? target;
        if (activeTarget !== 'postgresql' || (st.postgresRunning && st.databaseUrlConfigured)) {
          const tblRes = await fetchWorkspaceDatabaseTables(workspaceId, activeTarget);
          setTables(tblRes.tables);
        } else {
          setTables([]);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Nem sikerült lekérdezni az adatbázis állapotát.');
      } finally {
        setLoading(false);
      }
    },
    [target, workspaceId],
  );

  useEffect(() => {
    void loadDatabaseState();
  }, [loadDatabaseState]);

  const handleProvision = async () => {
    if (!workspaceId) return;
    setProvisioning(true);
    setError('');
    setNotice('');
    try {
      const res = await provisionWorkspaceDatabaseRemote(workspaceId);
      setStatus(res.status);
      onSyncEnvSecrets(res.envVars);
      setTarget('postgresql');
      setNotice('A PostgreSQL létrehozva, és a DATABASE_URL szinkronizálva lett a Titkok és .env fájlba.');
      const tblRes = await fetchWorkspaceDatabaseTables(workspaceId, 'postgresql');
      setTables(tblRes.tables);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Nem sikerült létrehozni a PostgreSQL adatbázist.');
    } finally {
      setProvisioning(false);
    }
  };

  const handleRunSql = async (sqlOverride?: string) => {
    if (!workspaceId) return;
    const text = (sqlOverride ?? sql).trim();
    if (!text) return;
    setRunningQuery(true);
    setError('');
    try {
      const res = await runWorkspaceDatabaseQueryRemote(workspaceId, text, target);
      setQueryResult(res);
      if (/^\s*(create|drop|alter|insert|update|delete)\b/i.test(text)) {
        void loadDatabaseState(target);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Az SQL végrehajtása sikertelen.');
    } finally {
      setRunningQuery(false);
    }
  };

  if (!workspaceId) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-[var(--ide-bg-primary)] p-6 text-center text-xs text-[var(--ide-text-muted)]">
        Csatlakozz egy felhős munkaterület-sandboxhoz az adatbázisok létrehozásához és kezeléséhez.
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[var(--ide-bg-primary)] p-4 text-[var(--ide-text-primary)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">Munkaterület adatbázis</h2>
          <p className="text-xs text-[var(--ide-text-muted)]">
            Beépített PostgreSQL és SQLite adatbázis-kezelő, szinkronizálva a munkaterület .env fájljával.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadDatabaseState()}
            disabled={loading}
            className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer disabled:opacity-50"
          >
            {loading ? 'Frissítés...' : 'Frissítés'}
          </button>
          <button
            type="button"
            onClick={onOpenSecrets}
            className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
          >
            Titkok megtekintése
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-[var(--ide-red-border)] bg-[var(--ide-red-soft)] px-3 py-2 text-xs text-[var(--ide-red)]">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-[var(--ide-green-border)] bg-[var(--ide-green-soft)] px-3 py-2 text-xs text-[var(--ide-green)]">
          {notice}
        </div>
      )}

      <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold">PostgreSQL szerver</span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  status?.postgresRunning && status?.databaseUrlConfigured
                    ? 'bg-[var(--ide-green-soft)] text-[var(--ide-green)]'
                    : 'bg-[var(--ide-amber-soft)] text-[var(--ide-amber)]'
                }`}
              >
                {status?.postgresRunning && status?.databaseUrlConfigured
                  ? 'Aktív'
                  : status?.postgresInstalled
                    ? 'Beállítás szükséges'
                    : 'Nincs létrehozva'}
              </span>
            </div>
            <p className="font-mono text-[11px] text-[var(--ide-text-muted)] break-all">
              {status?.maskedDatabaseUrl ?? 'A DATABASE_URL még nincs beállítva'}
            </p>
          </div>

          <button
            type="button"
            onClick={() => void handleProvision()}
            disabled={provisioning}
            className="h-9 rounded-lg bg-[var(--ide-accent)] px-3.5 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] cursor-pointer disabled:opacity-60 whitespace-nowrap"
          >
            {provisioning
              ? 'PostgreSQL létrehozása...'
              : status?.postgresRunning && status?.databaseUrlConfigured
                ? 'PostgreSQL újraszinkronizálása'
                : 'PostgreSQL adatbázis létrehozása'}
          </button>
        </div>

        {status && status.sqliteFiles.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--ide-border-subtle)] pt-3">
            <span className="text-[11px] text-[var(--ide-text-muted)]">Célpont:</span>
            <button
              type="button"
              onClick={() => {
                setTarget('postgresql');
                setSql("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';");
                void loadDatabaseState('postgresql');
              }}
              className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                target === 'postgresql'
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-secondary)]'
              }`}
            >
              PostgreSQL
            </button>
            {status.sqliteFiles.map((file) => (
              <button
                key={file}
                type="button"
                onClick={() => {
                  setTarget(file);
                  setSql("SELECT name FROM sqlite_master WHERE type='table';");
                  void loadDatabaseState(file);
                }}
                className={`rounded-md px-2.5 py-1 font-mono text-[11px] cursor-pointer ${
                  target === file
                    ? 'bg-[var(--ide-accent)] text-white'
                    : 'border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-secondary)]'
                }`}
              >
                {file}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
            Táblák ({tables.length})
          </h3>
          <span className="font-mono text-[11px] text-[var(--ide-text-muted)]">{target}</span>
        </div>
        {tables.length === 0 ? (
          <p className="text-xs text-[var(--ide-text-muted)]">
            Még nem található tábla. Hozz létre egy táblát az alábbi SQL-konzollal vagy futtasd az alkalmazás migrációit.
          </p>
        ) : (
          <div className="space-y-2">
            {tables.map((t) => (
              <div
                key={`${t.schema}.${t.name}`}
                className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-[var(--ide-accent)]">
                      {t.name}
                    </span>
                    <span className="text-[11px] text-[var(--ide-text-muted)]">
                      ~{t.rowCount} sor
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const quoted = `"${t.name.replace(/"/g, '""')}"`;
                      const nextSql = `SELECT * FROM ${quoted} LIMIT 50;`;
                      setSql(nextSql);
                      void handleRunSql(nextSql);
                    }}
                    className="rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                  >
                    Sorok böngészése
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {t.columns.map((col) => (
                    <span
                      key={col.name}
                      className="rounded border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-secondary)] px-2 py-0.5 font-mono text-[10px] text-[var(--ide-text-secondary)]"
                    >
                      {col.name}: {col.type}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
            SQL-lekérdező konzol
          </h3>
          <button
            type="button"
            onClick={() => void handleRunSql()}
            disabled={runningQuery}
            className="h-8 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] cursor-pointer disabled:opacity-60"
          >
            {runningQuery ? 'Futtatás...' : 'SQL futtatása'}
          </button>
        </div>

        <textarea
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleRunSql();
            }
          }}
          rows={4}
          spellCheck={false}
          aria-label="SQL-lekérdezés mező"
          placeholder="SELECT * FROM ...;"
          className="w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-2.5 font-mono text-xs text-[var(--ide-text-primary)]"
        />

        {queryResult && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] text-[var(--ide-text-muted)]">
              <span>{queryResult.message}</span>
              <span>{queryResult.durationMs} ms</span>
            </div>
            {queryResult.columns.length > 0 && (
              <div className="max-h-72 overflow-auto rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)]">
                <table className="w-full border-collapse text-left font-mono text-[11px]">
                  <thead className="sticky top-0 bg-[var(--ide-bg-secondary)]">
                    <tr>
                      {queryResult.columns.map((col) => (
                        <th
                          key={col}
                          className="border-b border-[var(--ide-border)] px-2.5 py-1.5 font-semibold text-[var(--ide-text-secondary)] whitespace-nowrap"
                        >
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {queryResult.rows.map((row, idx) => (
                      <tr key={idx} className="border-b border-[var(--ide-border-subtle)]">
                        {queryResult.columns.map((col) => (
                          <td
                            key={col}
                            className="max-w-xs truncate px-2.5 py-1.5 text-[var(--ide-text-primary)]"
                          >
                            {row[col] === null || row[col] === undefined
                              ? 'NULL'
                              : String(row[col])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}


