package executor

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHTTPGatewayRegistryMirror(t *testing.T) {
	backend := &recordingBackend{name: "registry"}
	server := httptest.NewServer(backend)
	defer server.Close()
	h := newTestGateway(t, GatewayConfig{Registry: server.URL, RegistryMirror: true})

	ping := httptest.NewRecorder()
	h.ServeHTTP(ping, httptest.NewRequest(http.MethodGet, "/v2/", nil))
	if ping.Code != http.StatusUnauthorized || ping.Header().Get("WWW-Authenticate") != "Bearer" {
		t.Fatalf("registry ping: status=%d headers=%v", ping.Code, ping.Header())
	}
	if backend.count() != 0 {
		t.Fatal("registry ping contacted the backend")
	}

	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "ubi9/ubi/manifests/latest"},
		{http.MethodGet, "ubi9/ubi/blobs/sha256:abc"},
		{http.MethodHead, "ubi9/ubi/blobs/sha256:abc"},
	} {
		req := httptest.NewRequest(tc.method, registryMirrorPrefix+tc.path, nil)
		req.Header.Set("Authorization", "Bearer gateway-token")
		req.Header.Set("Cookie", "session=client")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("registry pull %s %q: status=%d", tc.method, tc.path, rec.Code)
		}
		got := backend.last(t)
		if got.path != "/v2/"+tc.path || got.method != tc.method || got.header.Get("Authorization") != "" || got.header.Get("Cookie") != "" {
			t.Fatalf("registry backend received incorrect path or gateway credentials: %+v", got)
		}
	}

	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{http.MethodHead, "/v2/", http.StatusMethodNotAllowed},
		{http.MethodGet, "/v2/?scope=unexpected", http.StatusNotFound},
		{http.MethodPut, registryMirrorPrefix + "ubi9/ubi/manifests/latest", http.StatusMethodNotAllowed},
		{http.MethodGet, registryMirrorPrefix + "ubi9/ubi/tags/list", http.StatusNotFound},
		{http.MethodGet, registryMirrorPrefix + "ubi9%2fubi/manifests/latest", http.StatusNotFound},
		{http.MethodGet, registryMirrorPrefix + "ubi9/../ubi/manifests/latest", http.StatusNotFound},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != tc.status {
			t.Errorf("%s %s: status=%d, want %d", tc.method, tc.path, rec.Code, tc.status)
		}
	}
	if backend.count() != 3 {
		t.Fatalf("rejected registry requests reached the backend: calls=%d", backend.count())
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/registry/v2/", nil))
	if rec.Code != http.StatusOK || backend.last(t).path != "/v2/" {
		t.Fatalf("legacy registry alias changed: status=%d", rec.Code)
	}
}

func TestRegistryMirrorSignature(t *testing.T) {
	sig := "ubi9/ubi@sha256=" + strings.Repeat("a", 64) + "/signature-"
	for _, tc := range []struct {
		name, method, path string
		upstream, want     int
		body               string
	}{
		{"signature", http.MethodGet, sig + "1", http.StatusOK, http.StatusOK, "test signature"},
		{"head", http.MethodHead, sig + "1", http.StatusOK, http.StatusOK, ""},
		{"end of list", http.MethodGet, sig + "2", http.StatusNotFound, http.StatusNotFound, ""},
		{"redirect", http.MethodGet, sig + "1", http.StatusFound, http.StatusBadGateway, ""},
		{"query", http.MethodGet, sig + "1?ignored=1", 0, http.StatusNotFound, ""},
		{"encoded slash", http.MethodGet, strings.Replace(sig, "/", "%2F", 1) + "1", 0, http.StatusNotFound, ""},
		{"short digest", http.MethodGet, "ubi9/ubi@sha256=abc/signature-1", 0, http.StatusNotFound, ""},
		{"non-signature", http.MethodGet, "ubi9/ubi", 0, http.StatusNotFound, ""},
		{"write", http.MethodPost, sig + "1", 0, http.StatusMethodNotAllowed, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			transport := registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				calls++
				if tc.upstream == 0 {
					t.Fatal("rejected request contacted the signature store")
				}
				if req.URL.String() != redHatSigstore+tc.path || req.Method != tc.method || len(req.Header) != 0 {
					t.Fatal("signature request has the wrong URL, method or ingress headers")
				}
				resp := registryResponse(req, tc.upstream, tc.body)
				resp.Header.Set("Set-Cookie", "upstream=unexpected")
				if tc.upstream == http.StatusFound {
					resp.Header.Set("Location", "https://example.test/elsewhere")
				}
				return resp, nil
			})
			h := newRegistryMirrorGateway(http.NotFoundHandler(), true, transport)
			req := httptest.NewRequest(tc.method, registrySigstorePrefix+tc.path, nil)
			req.Header.Set("Authorization", "Bearer gateway-token")
			req.Header.Set("Cookie", "session=client")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want || rec.Header().Get("Location") != "" || rec.Header().Get("Set-Cookie") != "" {
				t.Fatalf("signature response: status=%d headers=%v", rec.Code, rec.Header())
			}
			if rec.Code == http.StatusOK && rec.Body.String() != tc.body {
				t.Fatalf("wrong signature body: %q", rec.Body.String())
			}
			if tc.upstream != 0 && calls != 1 {
				t.Fatalf("expected one signature-store request, got %d", calls)
			}
		})
	}
}

func TestRegistryMirrorNeedsConfiguredBackend(t *testing.T) {
	h := newTestGateway(t, GatewayConfig{Executor: "http://127.0.0.1:9090", RegistryMirror: true})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v2/", nil))
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("WWW-Authenticate") != "" {
		t.Fatalf("missing registry backend: status=%d headers=%v", rec.Code, rec.Header())
	}
}
