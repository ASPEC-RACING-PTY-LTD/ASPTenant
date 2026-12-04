import { useCallback, useEffect, useState } from 'react';
import {
  addPasskey,
  listPasskeys,
  type Passkey,
  passkeysSupported,
  removePasskey,
} from '../api.js';

/** A name for a new passkey from the device it is made on, for example "Windows" or "iPhone". */
function deviceName(): string {
  const agent = navigator.userAgent;
  const device = /iPhone/.test(agent)
    ? 'iPhone'
    : /iPad/.test(agent)
      ? 'iPad'
      : /Android/.test(agent)
        ? 'Android'
        : /Mac OS X/.test(agent)
          ? 'Mac'
          : /Windows/.test(agent)
            ? 'Windows'
            : /Linux/.test(agent)
              ? 'Linux'
              : 'This device';
  return device;
}

const when = (value: number) =>
  new Date(value).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

/**
 * The signed-in person's passkeys. A passkey signs in with the device's own unlock (Windows
 * Hello, Face ID, Touch ID, a fingerprint or a security key) instead of a password, in the
 * browser and in the installed mail app. No <form> here: it is also shown inside other forms.
 */
export function Passkeys({ heading = true }: { heading?: boolean }) {
  const [items, setItems] = useState<Passkey[] | null>(null);
  const [name, setName] = useState(deviceName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const supported = passkeysSupported();

  const load = useCallback(async () => setItems(await listPasskeys()), []);

  useEffect(() => {
    void load().catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [load]);

  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    void action()
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="passkeys">
      {heading ? <h2>Passkeys</h2> : null}
      <p>
        Sign in with this device's own unlock (Windows Hello, Face ID, Touch ID, a fingerprint or a
        security key) instead of your password. A passkey works in the browser and in the installed
        mail app on the same device, and one saved in iCloud Keychain, Google Password Manager or a
        password manager follows you to your other devices.
      </p>
      {error ? (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {items === null ? (
        <p className="muted">Loading…</p>
      ) : items.length === 0 ? (
        <p className="muted">No passkeys yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Added</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td>
                  {item.name ?? 'Passkey'}
                  {item.backedUp ? <span className="muted"> · synced</span> : null}
                </td>
                <td>{when(item.createdAt)}</td>
                <td>{item.lastUsedAt ? when(item.lastUsedAt) : 'Never'}</td>
                <td>
                  <button
                    className="btn btn-ghost"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm(`Remove the passkey "${item.name ?? 'Passkey'}"?`)) {
                        return;
                      }
                      run(async () => {
                        await removePasskey(item.id);
                        await load();
                        setNotice(
                          'Passkey removed. Also delete it from the device or password manager.',
                        );
                      });
                    }}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {supported ? (
        <div className="form-grid">
          <div className="field">
            <label htmlFor="passkey-name">Name of the new passkey</label>
            <input
              id="passkey-name"
              maxLength={100}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="field field-action">
            <button
              className="btn"
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const created = await addPasskey(name);
                  if (!created) return;
                  await load();
                  setNotice('Passkey added. Next time, choose "Sign in with a passkey".');
                })
              }
            >
              Add a passkey
            </button>
          </div>
        </div>
      ) : (
        <p className="muted">This browser cannot use passkeys.</p>
      )}
    </div>
  );
}
