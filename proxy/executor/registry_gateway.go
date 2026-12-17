package executor

import (
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const (
	registryMirrorPrefix   = "/v2/registry.redhat.io/"
	registrySigstorePrefix = "/registry.redhat.io/containers/sigstore/registry.redhat.io/"
	// registry.redhat.io/containers/sigstore redirects to this public store.
	redHatSigstore = "https://access.redhat.com/webassets/docker/content/sigstore/"
	// Same size limit the containers/image lookaside client uses.
	maxRegistrySignatureBytes = 4 << 20
)

var registrySignaturePath = regexp.MustCompile(`^` + registryRepository + `@sha256=[a-f0-9]{64}/signature-[1-9][0-9]*$`)

// The public ping and lookaside reads terminate here. Only validated Registry
// V2 pull paths reach the existing gateway's credentialed registry backend.
func newRegistryMirrorGateway(next http.Handler, registryConfigured bool, signatureTransport http.RoundTripper) http.Handler {
	sigstore := &http.Client{
		Transport:     signatureTransport,
		Timeout:       30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ping := r.URL.Path == "/v2/"
		pullPath, pull := strings.CutPrefix(r.URL.Path, registryMirrorPrefix)
		signaturePath, signature := strings.CutPrefix(r.URL.Path, registrySigstorePrefix)
		if !ping && !pull && !signature {
			next.ServeHTTP(w, r)
			return
		}
		if r.URL.RawPath != "" || r.URL.RawQuery != "" || r.URL.ForceQuery {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && (ping || r.Method != http.MethodHead) {
			allow := "GET, HEAD"
			if ping {
				allow = "GET"
			}
			w.Header().Set("Allow", allow)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !registryConfigured {
			http.Error(w, "registry backend not configured", http.StatusServiceUnavailable)
			return
		}
		switch {
		case ping:
			// Skopeo discovers the authentication scheme anonymously, then
			// sends its preset bearer on the pull requests. No realm call is
			// needed when the client is configured with --registry-token.
			// This replaces discovery for every client on this mux. Check
			// canonical consumers before rollout; see docs/redhat-registry-proxy.md.
			w.Header().Set("WWW-Authenticate", "Bearer")
			w.Header().Set("Docker-Distribution-API-Version", "registry/2.0")
			w.WriteHeader(http.StatusUnauthorized)
		case pull:
			path := "/v2/" + pullPath
			if !registryPullPath.MatchString(path) || strings.HasSuffix(path, "/tags/list") {
				http.NotFound(w, r)
				return
			}
			out := r.Clone(r.Context())
			out.URL.Path = path
			next.ServeHTTP(w, out)
		case signature:
			if !registrySignaturePath.MatchString(signaturePath) {
				http.NotFound(w, r)
				return
			}
			serveRegistrySignature(w, r, sigstore, signaturePath)
		}
	})
}

func serveRegistrySignature(w http.ResponseWriter, r *http.Request, sigstore *http.Client, path string) {
	// Build a new request so no ingress headers or credentials go upstream.
	req, err := http.NewRequestWithContext(r.Context(), r.Method, redHatSigstore+path, nil)
	if err != nil {
		http.Error(w, "invalid signature path", http.StatusBadRequest)
		return
	}
	resp, err := sigstore.Do(req)
	if err != nil {
		http.Error(w, "signature store unavailable", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		// The lookaside protocol uses 404 to mark the end of the signature list.
		http.NotFound(w, r)
		return
	}
	if resp.StatusCode != http.StatusOK {
		http.Error(w, "signature store unavailable", http.StatusBadGateway)
		return
	}
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRegistrySignatureBytes+1))
	if err != nil || len(body) > maxRegistrySignatureBytes {
		http.Error(w, "signature store response invalid", http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Write(body)
}
