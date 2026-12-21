# Security policy

Please report vulnerabilities privately through
[GitHub security advisories](https://github.com/real-kijmoshi/quanta/security/advisories/new)
rather than a public issue. Include the version (`quanta --version`), how you run it, and steps to reproduce.

Only the latest release receives fixes.

## Deployment notes

- Local mode (`quanta` or `quanta start`) binds to `127.0.0.1` only. Requests that really come from this computer are treated as the workspace owner. Do not put this port directly on an untrusted network.
- `quanta --share` and `quanta share` bind to every network interface. Remote clients still need an invitation link. Use network sharing only on networks you trust.
- `quanta --tunnel` and **Share over the internet** keep the local server on loopback and reach it through a Cloudflare quick tunnel or srv.us. The tunnel connects to a separate loopback port whose visitors are never treated as the local owner, whatever Host or forwarding headers they send. The tunnel service can see the traffic it carries. They need an invitation link, or the private owner link if you set `QUANTA_OWNER_TOKEN` and open `/#owner=<token>` on the public address. Keep that link private; changing or unsetting the token ends access through old owner cookies.
- A request that carries a proxy header such as `X-Forwarded-For` is never treated as the local owner. If you put your own proxy or tunnel in front of local mode, open the owner link once; for a team, use hosted mode.
- Invitations grant edit or view access to one board or one folder. Revoke them in the Share dialog. Revoking stops new requests, but files already saved on a recipient's device stay there. Use HTTPS when sharing outside a trusted network.
- Hosted mode (`QUANTA_AUTH=1`) requires accounts and an HTTPS public URL. Passwords use salted scrypt. Session cookies are HttpOnly and SameSite=Lax, and Secure on HTTPS; sessions expire after 30 days and are revoked on logout or password change. Login attempts are rate limited. Put a reverse proxy in front of the app and do not expose port 4173 directly.
- Data files and hosted settings are plain JSON and `.env` on disk. Anyone who can read that storage can read the workspace. Python code cards run on the host with the host user's privileges, only for the owner at that computer, and ask first when the code was not typed in that browser. JavaScript cards run in a worker without network access. Guests do not get host code execution.
- Never commit `.env`, API keys, or the `data/` folder. They are in `.gitignore`. Cloud provider keys stay in server environment variables.
- Hosted deployments are described in [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md). Local recovery and access limits are in [docs/LOCAL_RELEASE.md](docs/LOCAL_RELEASE.md).
