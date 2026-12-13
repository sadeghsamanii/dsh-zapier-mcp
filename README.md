# dsh-zapier-mcp

**English** | [Persian](README.fa.md)

Connect Zapier's MCP endpoint — more than 10,000 apps — to a DSH agent with a guided OAuth flow.

This is the **host half only**. The panel that drives it (a Zapier card and a marketplace tab) is rendered by [`dsh-mcp-studio`](../dsh-mcp-studio/), inside its Connections panel.

## Features

| Feature | What it does |
|---|---|
| Guided OAuth 2.1 | Dynamic Client Registration + PKCE against `mcp.zapier.com` — the user signs in to Zapier once and everything else is automatic |
| Tokens outside the config | Tokens are stored as a *grant record* in DSH's own credentials service; nothing secret is written into `cordis.patch.yml` |
| Credential reference | The access token is stored as `ZAPIER_MCP_TOKEN` and referenced in the MCP server header as `${credential:ZAPIER_MCP_TOKEN}`, so refreshes need no config edit |
| Automatic server registration | Registers an MCP server named `zapier` in `mcp-manager` and keeps its transport, URL and header in sync |
| App catalog | Reads Zapier's public app directory and caches it (6 h for apps, 24 h for categories) |
| Marketplace actions | Search apps, open the right Zapier connection page for an app, and provision the connected apps' actions as MCP tools |
| Disconnect | Revokes the token at Zapier when possible, clears the grant, and disables the MCP server entry |

## Requirements

| | |
|---|---|
| **DSH** | `0.2.x` — `engines.dsh` is `>=0.2.0 <0.3.0` (built and tested against `0.2.2-rc.5`) |
| **Node.js** | 18 or newer (whatever your DSH install already uses) |
| **npm packages** | none — the plugin ships zero dependencies |
| **Build step** | none — `lib/` is committed |
| **DSH plugin** | [`dsh-mcp-studio`](../dsh-mcp-studio/) for the UI, and an active `mcp-manager` settings row |
| **DSH service** | the `credentials` service must be available (it holds the OAuth grant) |
| **External service** | a Zapier account, plus outbound HTTPS to `mcp.zapier.com` and `zapier.com` |

## Install

### Scripted (recommended)

From the repository root:

```bash
./install.sh --only dsh-zapier-mcp,dsh-mcp-studio
```

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Only dsh-zapier-mcp,dsh-mcp-studio
```

Both installers accept the same options:

| `install.sh` | `install.ps1` | Meaning |
|---|---|---|
| `--list` | `-List` | list the bundled plugins and exit |
| `--dry-run` | `-DryRun` | print what would change, change nothing |
| `--only a,b` | `-Only a,b` | install only the named plugin folders |
| `--profile web` | `-Profile web` | target profile (default: `web`, then `desktop`, then the first one found) |
| `--data ~/.dsh` | `-Data <path>` | DSH data directory |

The data directory is auto-detected as `$DSH_HOME` → `$DSH_DATA` → `~/.dsh` → `/home/dsh/.dsh`; on Windows `%USERPROFILE%\.dsh` → `%APPDATA%\dsh`.

Omit `--only` / `-Only` to install all seven plugins. Re-running is safe: a plugin that is already registered is left alone.

For each plugin the installer:

1. copies `packages/<folder>/` to `<dsh>/plugins/<folder>/`
2. links `<dsh>/profiles/<profile>/node_modules/<package-name>` to that folder (a symlink; on Windows it falls back to a junction, then to a plain copy)
3. inserts one block into `<dsh>/profiles/<profile>/cordis.patch.yml`, immediately **before** the `# reload-marker:` line

```yaml
- insert:
 - id: zapier-mcp
 name: dsh-zapier-mcp
```

`<dsh>` is `~/.dsh` on Linux/macOS and `%USERPROFILE%\.dsh` on Windows.

### Manual

1. **Copy** the folder into the DSH data directory:

```bash
cp -a packages/dsh-zapier-mcp ~/.dsh/plugins/
```

2. **Link** it into the profile so DSH resolves the package by name:

```bash
ln -s ~/.dsh/plugins/dsh-zapier-mcp ~/.dsh/profiles/web/node_modules/dsh-zapier-mcp
```

```powershell
New-Item -ItemType SymbolicLink `
 -Path "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-zapier-mcp" `
 -Target "$env:USERPROFILE\.dsh\plugins\dsh-zapier-mcp"
```

3. **Register** it in `<dsh>/profiles/<profile>/cordis.patch.yml` — add the block shown above **before** the `# reload-marker:` line. The `id` must be unique: a duplicate `id` replaces the earlier block and breaks the configuration.

4. **Restart DSH.** The host half is loaded at startup.

### After installing

Restart DSH once. After that, **UI changes need no restart**: DSH serves plugin client bundles from disk, so a browser refresh is enough.

## Usage

1. Install [`dsh-mcp-studio`](../dsh-mcp-studio/) as well — it renders the Zapier UI.
2. Open the Connections panel in the sidebar.
3. On the **Zapier card**, press Connect to Zapier. You are sent to Zapier, sign in, and approve. The callback stores the grant, registers the `zapier` MCP server and returns you to the dashboard.
4. Switch to the **marketplace** tab to search the app catalog and connect individual apps.
5. Press Refresh tools after connecting apps so their actions are provisioned as MCP tools.
6. The agent now sees the Zapier tools like any other MCP server, under `mcp__zapier__<tool>`.

Disconnecting from the same card revokes the token at Zapier when the endpoint allows it, clears the stored grant and disables the server entry.

### HTTP API

All routes live under `/zapier-mcp/api`:

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/state` | connection state, email, scopes, expiry, redirect URI, MCP URL |
| `GET` | `/start` | begin the OAuth flow — returns the authorize URL |
| `GET` | `/callback` | OAuth redirect target (public, protected by the `state` parameter) |
| `GET` | `/catalog` | app catalog (`?pages=1..10`, `?refresh=1`) |
| `GET` | `/categories` | app categories (`?refresh=1`) |
| `GET` | `/connections` | connected apps and their action counts |
| `GET` | `/tools` | tools currently exposed by the Zapier MCP server |
| `POST` | `/disconnect` | revoke and clear the grant |
| `POST` | `/discover` | `{ query }` — search Zapier actions |
| `POST` | `/connect-app` | `{ app }` — resolve the app's Zapier connection page |
| `POST` | `/sync-tools` | provision the connected apps' actions |
| `POST` | `/sync` | re-sync the `mcp-manager` entry |
| `POST` | `/call` | `{ name, arguments }` — call one Zapier MCP tool |

JSON bodies are capped at 64 KB.

### Where state lives

| What | Where |
|---|---|
| OAuth grant (access/refresh token, email, scopes) | DSH `credentials` service, record `mcp-studio/zapier-oauth` |
| Token reference used by the MCP server | credential `ZAPIER_MCP_TOKEN` |
| Encrypted metadata, client registration, catalog cache | `<dsh>/plugins/dsh-zapier-mcp/data/zapier.json` |
| AES-256-GCM master key for that file | `<dsh>/plugins/dsh-zapier-mcp/data/zapier.key` |
| The MCP server entry | `mcp-manager` settings, server name `zapier` |

## Configuration

| Variable | Meaning |
|---|---|
| `DSH_HOME` | DSH data directory; defaults to `~/.dsh` (`%USERPROFILE%\.dsh` on Windows) |
| `DSH_PROFILE` | profile folder that owns `cordis.patch.yml` |

There are no plugin-specific environment variables. The OAuth redirect URI is derived from the incoming request (`x-forwarded-proto` / `x-forwarded-host`, falling back to the socket and `Host` header), so behind a reverse proxy make sure those headers are forwarded.

## Troubleshooting

1. **There is no Zapier card anywhere.** The UI is rendered by `dsh-mcp-studio`; install that plugin too. This package alone exposes only the HTTP API.
2. **The connect flow ends in "The connection request is not valid".** The `state` parameter did not match a pending entry — it expires after 20 minutes. Start the flow again from the panel.
3. **The browser lands on an unreachable address after approving.** The redirect URI is built from the request's host. Behind a proxy, forward `X-Forwarded-Host` and `X-Forwarded-Proto`, or open DSH through the same host name the browser uses.
4. **`409` "Connect your Zapier account first" or "The Zapier token has expired".** There is no usable grant, or the token expired and no refresh token was issued. Disconnect and connect again.
5. **`The mcp-manager entry is not enabled`.** The `mcp-manager` settings row is missing from the profile, so the server entry cannot be created. Enable the official MCP manager plugin in that profile.
6. **Connected, but the agent has no Zapier tools.** Connect at least one app in the marketplace tab, then press Refresh tools.

## Notes and limitations

- **The UI is currently Persian (RTL)**, and it lives in `dsh-mcp-studio`, not in this package.
- This package has **no client half**: there is no `src/client/` and no sidebar entry of its own.
- No token is ever written into a configuration file; the server header only carries the `${credential:ZAPIER_MCP_TOKEN}` reference.
- Outbound HTTPS to `mcp.zapier.com` and `zapier.com` is required; without it the catalog and the OAuth flow fail.
- The catalog reports a total of about 10,697 apps but only the pages you request are fetched and cached.
- `lib/` is committed. If you edit `src/`, run `node build.mjs` (it writes `lib/index.js`, `lib/impl.js` and `lib/zapier.js`) and commit the output.

## License

[MIT](../../LICENSE)
