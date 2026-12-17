# The official MCP Registry entry (com.shatale)

SHAT-9258. Shatale is listed in the official MCP Registry (registry.modelcontextprotocol.io) as
`com.shatale/shatale-mcp-server`. The entry carries two ways to connect:

- the remote: `https://mcp.shatale.com`, Streamable HTTP, sign-in by OAuth;
- the npm package `shatale-mcp-server` (stdio), whose published `package.json` carries
  `"mcpName": "com.shatale/shatale-mcp-server"`.

The registry is in preview and may reset its data. Re-publishing is the same workflow, run by hand.

## Once: prove that we own shatale.com

The `com.shatale/*` namespace is proved by a DNS TXT record on the **apex** of shatale.com and the
matching private key in CI. The person who can change DNS and repository secrets does this:

1. Make the key, on a trusted machine, into an empty directory outside the repository:

   ```
   OPENSSL=/opt/homebrew/opt/openssl@3/bin/openssl scripts/mcp-registry-dns-key.sh ~/mcp-registry-key
   ```

   It prints only the TXT record. The private key stays in that directory (`key.pem`, `private-key.hex`, both mode 600).

2. Add the printed record at the DNS provider of shatale.com (GoDaddy; name `@`, type TXT):

   ```
   v=MCPv1; k=ed25519; p=<the public key the script printed>
   ```

   It is placed next to the existing apex TXT records (SPF, site verification) and does not replace them.
   Check: `dig +short TXT shatale.com` lists it.

3. In GitHub, repository `Shatale-SASU/shatale-mcp-server`, create the environment `mcp-registry`. Add the secret
   `MCP_PRIVATE_KEY` there with the content of `private-key.hex`. Then delete `private-key.hex`. Keep `key.pem`
   where keys are kept: it is the only copy, and a lost key means a new TXT record.

Rotating the key: make a new one, replace the TXT record, and remove the old one. A stale record left on the apex is
tried first and makes the login fail.

## Before the first publication: release the npm package with the new `mcpName`

The registry checks the npm package it lists: the version `server.json` names must already be on npm, and its
`package.json` there must carry `"mcpName": "com.shatale/shatale-mcp-server"`. 2.3.1 and older carry the old
`io.github.Shatale-SASU/...` name, and the registry refuses them for `com.shatale`. So, in this order:

1. The release owner releases the next version to npm from main, as any release (`publish.yml`), with this
   `mcpName` in `package.json` and that same version in `server.json`.
2. Check that npm serves it: `npm view shatale-mcp-server@<version> mcpName` prints `com.shatale/shatale-mcp-server`.
3. Only then publish to the registry (next section). Published earlier, the entry is refused.

## Every release

The workflow `.github/workflows/publish-mcp-registry.yml` runs by itself after a release has published to npm
(`publish.yml`, triggered by the release). Before anything goes out, it:

- checks that the tag is on main and that `package.json`, `server.json` and the tag name one version and one name;
- verifies the `mcp-publisher` archive against the registry's own release (Sigstore) and runs `validate`;
- waits until npm serves that version **with** `mcpName` equal to the registry name;
- signs in with `login dns --domain shatale.com` and publishes.

By hand (first publication, or after a registry reset): Actions → «Publish to the official MCP Registry» → Run,
`publish_tag` = a tag whose version is already on npm.

⚠️ The first publication waits for the npm release in the section above: `publish_tag` must be that release's tag,
not 2.3.1 or older.
