# Red Hat registry pull proxy

The proxy can pull images from `registry.redhat.io` on behalf of Podman and
Skopeo clients. Registry Service Account credentials stay in the proxy container.
It exchanges them for repository-scoped bearer tokens, caches those tokens until
shortly before expiry, and streams manifests and layers. Only GET and HEAD of
Registry V2 pull endpoints are permitted. Pushes and token endpoint access are
blocked.

## Enable in a deployment

The listener on **8451** is disabled when both `REGISTRY_REDHAT_USERNAME` and
`REGISTRY_REDHAT_TOKEN` are absent. Supplying both enables it; supplying only one
is a startup configuration error. `REGISTRY_AUTH_LISTEN` optionally overrides the
listen address (default `:8451`). `/healthz` reports that the listener is running;
it does not verify upstream credentials or image entitlements.

The shared OpenShift template and the obsint custom proxy template use optional
keys from `REGISTRY_SECRET_NAME` (default `redhat-registry-credentials`):

| Secret key | Value |
| --- | --- |
| `registry-redhat-username` | Full Registry Service Account username, including the `account-number|` prefix |
| `registry-redhat-token` | The service account password/token, stored as plain text in the Vault field |

Use the existing app-interface Vault-to-Kubernetes Secret integration. For
example, after creating the Vault entry, add a resource like this to the
deployment namespace's `openshiftResources` (replace the path and version):

```yaml
- provider: vault-secret
  path: <team-vault-path>/redhat-registry-credentials
  name: redhat-registry-credentials
  version: 1  # replace with the actual Vault version
  annotations:
    qontract.recycle: "true"
```

Put the two keys above in that Vault entry. Do not commit credential values or
apply the placeholder path. The proxy reads Kubernetes Secret-backed environment
variables; it does not connect directly to Vault. No Secret needs to exist for
deployments that do not use this feature.

Build and release a proxy image containing this change, then set
`PROXY_IMAGE_TAG` to that release. Reconcile the proxy Deployment, Service and
NetworkPolicy, plus the bot egress policy allowing port 8451. The supplied
templates include that port. Update the pinned Vault version and restart/recycle
the proxy after credential rotation, since environment variables are read at
startup. Remove both keys and recycle the proxy to disable the listener.

For Compose, set the same two environment variables in `.env`. Compose supplies
them to the proxy and explicitly clears them in the bot and memory-server.
The endpoint is `http://proxy:8451` on the internal network.

## Configure Podman or Skopeo

After enabling the proxy, merge this entry into the container client's
`~/.config/containers/registries.conf` (or its managed system configuration).
Replace the hostname with the deployed proxy Service name:

```toml
[[registry]]
prefix = "registry.redhat.io"
location = "devbot-obsint-processing-proxy:8451"
insecure = true
```

This maps the original registry name to the internal pull proxy. `insecure`
allows HTTP on that internal connection; proxy-to-registry and proxy-to-CDN
connections always use verified HTTPS. Keep the service internal to the bot
network: clients allowed to connect can pull images accessible to the service
account. Set `NO_PROXY` and `no_proxy` to include the proxy Service hostname so
the internal request bypasses Squid (the obsint bot template already does this).

For remote Podman, install the configuration on the machine running the Podman
service. No registry login or registry credential file is needed in the bot.
Then use normal image references, for example:

```sh
podman pull registry.redhat.io/ubi9/ubi:latest
skopeo copy docker://registry.redhat.io/ubi9/ubi:latest dir:/tmp/ubi9-image
```

For an initial check without a registry-name mapping, address the internal
endpoint directly:

```sh
curl --fail http://devbot-obsint-processing-proxy:8451/v2/
skopeo copy --src-tls-verify=false \
  docker://devbot-obsint-processing-proxy:8451/ubi9/ubi:latest dir:/tmp/ubi9-image
```

Skopeo `copy` exercises layer downloads as well as manifest access. A successful
`/v2/` check alone does not verify access to a particular repository.

The proxy follows signed layer redirects to `cdn.quay.io`, `cdn01.quay.io`,
`cdn02.quay.io`, and `cdn03.quay.io` without forwarding registry credentials.
Those hosts and `registry.redhat.io` must be reachable on HTTPS from the proxy.
Bots receive the streamed layer, so they need no additional Squid/CDN access.
For clients using Squid directly, its allowlist also includes the registry and
these four CDN hosts; `sso.redhat.com` is covered by the existing `.redhat.com` rule.
Unexpected redirect destinations fail closed. Token exchange failures return a
generic 502 without exposing the upstream response or credential values.

## Skopeo through the sandbox services gateway

Sandbox images need `/usr/bin/skopeo`. Only that binary can use the registry
routes on the selected services gateway, and OpenShell binds the bearer to
the pull path. The proxy connects to `registry.redhat.io` and holds the
registry service-account credentials.

1. **Check existing canonical `/v2/` consumers before enabling the mirror.**
   Inventory registry clients using the target services-gateway hostname,
   including CI jobs, scripts and health checks, and confirm with their owners
   whether they depend on the existing backend discovery response. Enabling
   the mirror replaces `GET /v2/` for every client on that gateway with a
   local `401` and `WWW-Authenticate: Bearer` without a token realm. It works
   with Skopeo's preset `--registry-token`, but clients without a preset token
   may fail discovery. The direct registry listener on `:8451` is unaffected.
   Do not enable the flag on a shared gateway until this check is complete.

   If any consumers still require the existing discovery behavior, use a
   **dedicated mirror hostname backed by a separately configured gateway
   deployment**. Keep the mirror flag off and the existing OAuth configuration
   on the original gateway. A second hostname pointing at the same enabled
   mux does not isolate the change: this handler does not route by hostname.
   Select the isolated services gateway for the consuming sandbox through
   `PROXY_URL` (with the profile-gateway flag enabled), or through the
   deployment-level services-gateway URL. This selects the sandbox's other
   services routes too, so the isolated gateway must also provide those
   required services.
2. Deploy the proxy image with this support. With the existing registry
   backend configured, enable `AGENT_HTTP_GATEWAY_ENABLED` and
   `AGENT_HTTP_REGISTRY_GATEWAY_ENABLED` on the proxy deployment.
3. In the enabling deployment template, add these two arguments to
   **`oauth-services`**. Apply them only after the upgraded mux serves the
   local challenge and read-only signature handler. Skopeo's registry ping
   and lookaside client do not send a bearer. The manifest and blob subtree
   remains behind the existing TokenReview and SAR.

   ```yaml
   - '--skip-auth-regex=^/v2/$'
   - '--skip-auth-regex=^/registry[.]redhat[.]io/containers/sigstore/registry[.]redhat[.]io/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*@sha256=[0-9a-f]{64}/signature-[1-9][0-9]*$'
   ```

4. Deploy the dispatcher with `AGENT_DISPATCHER_REGISTRY_GATEWAY_ENABLED=true`.
   This is a deployment-level opt-in for the effective services gateway,
   including per-profile selection where configured. Both registry gateway
   flags default to `false`.

The local `GET /v2/` returns a `401` Bearer challenge without contacting the
registry. Authenticated `GET` and `HEAD` of manifests and blobs under
`/v2/registry.redhat.io/` drop the mirror prefix and use the existing pull
backend. Lookaside requests go to the fixed public Red Hat signature store
at `https://access.redhat.com/webassets/docker/content/sigstore/` without
ingress headers or credentials. A `404` from the store ends the signature list.

Using the HTTPS origin from `EXECUTOR_HTTP_URL`, create a task-local
`registries.conf` and add a lookaside entry to a task-local copy of the existing
`registries.d` directory. Replace `gateway.example.org` with that origin's
host (including any explicit port):

```toml
[[registry]]
prefix = "registry.redhat.io"
location = "gateway.example.org/registry.redhat.io"
```

```yaml
docker:
  "gateway.example.org/registry.redhat.io":
    sigstore: https://gateway.example.org/registry.redhat.io/containers/sigstore
```

Set `$conf` and `$sigdir` to the configuration file and directory above,
and `$image_dir` to a writable destination directory. Use the runtime-supplied
`EXECUTOR_TOKEN` placeholder and retain the system signature policy. Inspect
the tag with `--no-tags`, then copy the resolved digest to a local OCI layout.
`--remove-signatures` omits the signatures from the OCI destination; the
source signature policy still applies during `copy`.

```sh
digest=$(skopeo --registries-conf "$conf" --registries.d "$sigdir" inspect --no-tags \
  --registry-token "$EXECUTOR_TOKEN" --format '{{.Digest}}' \
  docker://registry.redhat.io/ubi9/ubi:latest) || exit 1
skopeo --registries-conf "$conf" --registries.d "$sigdir" copy \
  --src-registry-token "$EXECUTOR_TOKEN" --remove-signatures \
  "docker://registry.redhat.io/ubi9/ubi@$digest" "oci:$image_dir/image:scan"
```

On stage, verify that an anonymous manifest request fails, an authenticated
inspect returns a digest, and the copy verifies the signature and downloads
the layers. Also exercise the existing canonical clients identified above;
when using an isolated mirror, verify their discovery and pulls still work
on the original hostname. For rollback, disable the dispatcher flag first.
Remove the two sidecar arguments before disabling the proxy flag or rolling
back the proxy image.

## References

- [Red Hat Container Registry Authentication](https://access.redhat.com/articles/RegistryAuthentication)
- [Distribution token authentication](https://distribution.github.io/distribution/spec/auth/token/)
- [Red Hat registry CDN hosts](https://access.redhat.com/articles/6999582)
- [Podman/Skopeo registry remapping configuration](https://github.com/containers/image/blob/main/docs/containers-registries.conf.5.md)

The token endpoint is fixed to the HTTPS realm advertised by
`https://registry.redhat.io/v2/` on 2026-11-03:
`https://registry.redhat.io/auth/realms/rhcc/protocol/redhat-docker-v2/auth`,
with service `docker-registry`. Clients cannot override the token endpoint,
registry host, or `pull` scope.
