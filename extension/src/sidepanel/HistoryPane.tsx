// Past sessions created by the extension; picking one loads it and the next message continues it.

import { useEffect, useState } from "react";
import { errorMessage } from "../shared/errors";
import type { HistoryEntry } from "../shared/types";

type Props = {
  load: () => Promise<HistoryEntry[]>;
  onPick: (entry: HistoryEntry) => Promise<void>;
  onDone: () => void;
};

export function HistoryPane({ load, onPick, onDone }: Props) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    load().then(setEntries).catch((err) => setError(errorMessage(err)));
  }, [load]);

  async function pick(entry: HistoryEntry) {
    try {
      await onPick(entry);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <div className="uih-history">
      {error && <p className="uih-msg error">{error}</p>}
      {!entries && !error && <p className="uih-msg">Loading…</p>}
      {entries?.length === 0 && <p className="uih-msg">No past sessions yet.</p>}
      {entries?.map((e) => (
        <button key={e.sessionId} className="uih-history-item" onClick={() => void pick(e)}>
          <span>{e.title}</span>
          <small>
            {new Date(e.lastModified).toLocaleString()} · {e.cwd}
          </small>
        </button>
      ))}
    </div>
  );
}
