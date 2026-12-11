package executor

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func gzipped(t *testing.T, body string) string {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write([]byte(body)); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.String()
}

func TestLightwellGatewayProxiesAndRewrites(t *testing.T) {
	calls := 0
	transport := registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.URL.String() != "https://packages.redhat.com/lightwell/python/validated/simple/cachebox/?q=1" {
			t.Fatalf("wrong upstream URL: %s", req.URL.String())
		}
		if req.Method != http.MethodGet {
			t.Fatalf("wrong method: %s", req.Method)
		}
		wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("18470410|bot:vault-token"))
		if got := req.Header.Get("Authorization"); got != wantAuth {
			t.Fatalf("Authorization=%q, want %q", got, wantAuth)
		}
		for _, name := range []string{
			"Cookie", "Proxy-Authorization", "X-Forwarded-Access-Token", "X-Forwarded-User", "X-Forwarded-Groups",
			"X-Forwarded-Email", "X-Forwarded-Preferred-Username", "X-Auth-Request-Email", "Accept-Encoding",
		} {
			if got := req.Header.Get(name); got != "" {
				t.Fatalf("%s leaked upstream as %q in %v", name, got, req.Header)
			}
		}
		body := `<html><a href="https://packages.redhat.com/api/pulp-content/pkg.whl">wheel</a><a href='/lightwell/python/validated/files/sdist.tar.gz'>sdist</a></html>`
		resp := registryResponse(req, http.StatusOK, body)
		resp.ContentLength = int64(len(body))
		resp.Header.Set("Content-Length", fmt.Sprint(len(body)))
		resp.Header.Set("Content-Type", "text/html")
		resp.Header.Set("Location", "https://packages.redhat.com/lightwell/python/validated/simple/cachebox/")
		resp.Header.Set("Link", `<https://packages.redhat.com/api/pypi/cachebox/>; rel="next"`)
		resp.Header.Set("Set-Cookie", "upstream=secret")
		return resp, nil
	})
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "18470410|bot", token: "vault-token"}, transport)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/packages-redhat/lightwell/python/validated/simple/cachebox/?q=1", nil)
	req.Header.Set("Authorization", "Bearer sandbox-token")
	req.Header.Set("Cookie", "session=client")
	req.Header.Set("Proxy-Authorization", "Basic client")
	req.Header.Set("X-Forwarded-Access-Token", "forwarded-token")
	req.Header.Set("X-Forwarded-User", "forwarded-user")
	req.Header.Set("X-Forwarded-Groups", "forwarded-group")
	req.Header.Set("X-Forwarded-Email", "forwarded@example.test")
	req.Header.Set("X-Forwarded-Preferred-Username", "forwarded-preferred")
	req.Header.Set("X-Auth-Request-Email", "oauth@example.test")
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if calls != 1 {
		t.Fatalf("upstream calls=%d", calls)
	}
	if got := rec.Header().Get("Location"); got != "/packages-redhat/lightwell/python/validated/simple/cachebox/" {
		t.Fatalf("rewritten Location=%q", got)
	}
	if got := rec.Header().Get("Link"); got != `</packages-redhat/api/pypi/cachebox/>; rel="next"` {
		t.Fatalf("rewritten Link=%q", got)
	}
	if rec.Header().Get("Set-Cookie") != "" {
		t.Fatalf("sensitive upstream header leaked: %v", rec.Header())
	}
	body := rec.Body.String()
	for _, want := range []string{"href=\"/packages-redhat/api/pulp-content/pkg.whl\"", "href='/packages-redhat/lightwell/python/validated/files/sdist.tar.gz'"} {
		if !strings.Contains(body, want) {
			t.Fatalf("body missing %q: %s", want, body)
		}
	}
	if got, want := rec.Header().Get("Content-Length"), fmt.Sprint(rec.Body.Len()); got != want {
		t.Fatalf("Content-Length=%q, want rewritten length %q", got, want)
	}
}

func TestLightwellGatewayStripsAcceptEncodingForIndexRewrite(t *testing.T) {
	transport := registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		if got := req.Header.Get("Accept-Encoding"); got != "" {
			resp := registryResponse(req, http.StatusOK, gzipped(t, `<a href="https://packages.redhat.com/api/pulp-content/pkg.whl">wheel</a>`))
			resp.Header.Set("Content-Type", "text/html")
			resp.Header.Set("Content-Encoding", "gzip")
			return resp, nil
		}
		resp := registryResponse(req, http.StatusOK, `<a href="https://packages.redhat.com/api/pulp-content/pkg.whl">wheel</a>`)
		resp.Header.Set("Content-Type", "text/html")
		return resp, nil
	})
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "u", token: "t"}, transport)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/packages-redhat/lightwell/python/validated/simple/pkg/", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `href="/packages-redhat/api/pulp-content/pkg.whl"`) {
		t.Fatalf("body not rewritten: %s", rec.Body.String())
	}
}

func TestLightwellGatewayFailsClosedOnEncodedIndex(t *testing.T) {
	transport := registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		resp := registryResponse(req, http.StatusOK, gzipped(t, `<a href="https://packages.redhat.com/api/pulp-content/pkg.whl">wheel</a>`))
		resp.Header.Set("Content-Type", "text/html")
		resp.Header.Set("Content-Encoding", "gzip")
		return resp, nil
	})
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "u", token: "t"}, transport)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/packages-redhat/lightwell/python/validated/simple/pkg/", nil))
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status=%d", rec.Code)
	}
}

func TestLightwellGatewayJSONRewrite(t *testing.T) {
	transport := registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		resp := registryResponse(req, http.StatusOK, `{"files":[{"url":"https://packages.redhat.com/api/pulp-content/pkg.whl"},{"url":"/api/pypi/pkg"}]}`)
		resp.Header.Set("Content-Type", "application/vnd.pypi.simple.v1+json")
		return resp, nil
	})
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "u", token: "t"}, transport)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/packages-redhat/lightwell/python/validated/simple/pkg/", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d", rec.Code)
	}
	body := rec.Body.String()
	if !strings.Contains(body, `"/packages-redhat/api/pulp-content/pkg.whl"`) || !strings.Contains(body, `"/packages-redhat/api/pypi/pkg"`) {
		t.Fatalf("json not rewritten: %s", body)
	}
}

func TestLightwellGatewayForeignRedirectFailsClosed(t *testing.T) {
	transport := registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		resp := registryResponse(req, http.StatusFound, "")
		resp.Header.Set("Location", "https://evil.example.test/pkg.whl")
		return resp, nil
	})
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "u", token: "t"}, transport)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/packages-redhat/api/pulp-content/lightwell/python/validated/pkg.whl", nil))
	if rec.Code != http.StatusBadGateway {
		body, _ := io.ReadAll(rec.Result().Body)
		t.Fatalf("status=%d body=%s", rec.Code, string(body))
	}
}

func TestLightwellGatewayAllowsEncodedPlusInArtifactPath(t *testing.T) {
	transport := registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path != "/api/pulp-content/lightwell/python/validated/pkg+local.whl" {
			t.Fatalf("Path=%q", req.URL.Path)
		}
		if req.URL.RawPath != "/api/pulp-content/lightwell/python/validated/pkg%2Blocal.whl" {
			t.Fatalf("RawPath=%q", req.URL.RawPath)
		}
		return registryResponse(req, http.StatusOK, "wheel"), nil
	})
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "u", token: "t"}, transport)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/packages-redhat/api/pulp-content/lightwell/python/validated/pkg%2Blocal.whl", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestLightwellGatewayRejectsInvalidRequests(t *testing.T) {
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "u", token: "t"}, registryRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		t.Fatal("rejected request reached upstream")
		return nil, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{http.MethodPost, "/packages-redhat/lightwell/python/validated/simple/pkg/", http.StatusMethodNotAllowed},
		{http.MethodGet, "/packages-redhat/other/path", http.StatusNotFound},
		{http.MethodGet, "/packages-redhat/api/pypi/../../admin", http.StatusNotFound},
		{http.MethodGet, "/packages-redhat/api/pypi/a%2Fb", http.StatusNotFound},
		{http.MethodGet, "/packages-redhat/api/pulp-content/lightwell%2Fpython/validated/pkg.whl", http.StatusNotFound},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != tc.status {
			t.Fatalf("%s %s: status=%d want=%d", tc.method, tc.path, rec.Code, tc.status)
		}
	}
}

func TestLightwellGatewayRequiresCompleteCredentials(t *testing.T) {
	if _, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{username: "u"}, http.DefaultTransport); err == nil {
		t.Fatal("partial credentials should fail")
	}
	h, err := newLightwellGateway(http.NotFoundHandler(), lightwellCredentials{}, http.DefaultTransport)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/packages-redhat/lightwell/python/validated/simple/pkg/", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status=%d", rec.Code)
	}
}
