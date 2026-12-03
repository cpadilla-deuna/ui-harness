// Picker of running servers: probes ports 11000+ (`GET /about`) and lists each
// instance with the directory it works on, so the dev picks the right repo.

import { useCallback, useEffect, useState } from "react";
import { baseUrl, discoverServers } from "../shared/discovery";
import { errorMessage } from "../shared/errors";
import { BASE_PORT, PORT_SPAN, type AboutInfo } from "../shared/types";

type Props = {
  /** Currently configured server, to mark it in the list. */
  serverUrl: string;
  onSelect: (info: AboutInfo) => void;
};

export function ServerPicker({ serverUrl, onSelect }: Props) {
  const [servers, setServers] = useState<AboutInfo[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scan = useCallback(async () => {
    setScanning(true);
    setError(null);
    try {
      setServers(await discoverServers({ extraUrls: [serverUrl] }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setScanning(false);
    }
  }, [serverUrl]);

  // One scan when the settings open; after that it is on demand (the button).
  useEffect(() => {
    void scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="uih-servers">
      <div className="uih-servers-head">
        <span>Available servers</span>
        <button className="uih-tool-btn" onClick={() => void scan()} disabled={scanning}>
          {scanning ? "Searching…" : "↻ Search"}
        </button>
      </div>

      {servers?.map((info) => (
        <button
          key={info.url}
          className="uih-server"
          aria-pressed={sameServer(info.url, serverUrl)}
          onClick={() => onSelect(info)}
          title={info.cwd}
        >
          <span className="uih-server-top">
            <strong>{info.name}</strong>
            {info.branch && <em>{info.branch}</em>}
            <small>:{info.port}</small>
          </span>
          <span className="uih-server-path">{info.cwd}</span>
          <span className="uih-server-meta">
            {info.sessions} session{info.sessions === 1 ? "" : "s"} · pid {info.pid}
          </span>
        </button>
      ))}

      {servers?.length === 0 && !scanning && (
        <small>
          None on {BASE_PORT}-{BASE_PORT + PORT_SPAN - 1}. Start one with
          {" "}<code>bun run index.tsx /path/to/repo</code>.
        </small>
      )}
      {error && <small className="uih-settings-note">{error}</small>}
    </div>
  );
}

/** Same instance: same port and both loopback (localhost ≡ 127.0.0.1). */
function sameServer(a: string, b: string): boolean {
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return false;
  return left.port === right.port && left.host === right.host;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parse(url: string): { host: string; port: string } | null {
  try {
    const { hostname, port, protocol } = new URL(baseUrl(url));
    return {
      host: LOOPBACK.has(hostname) ? "loopback" : hostname,
      port: port || (protocol === "https:" ? "443" : "80"),
    };
  } catch {
    return null;
  }
}
