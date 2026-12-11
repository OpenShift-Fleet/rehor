package executor

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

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
		if req.Header.Get("Authorization") == "" || !strings.HasPrefix(req.Header.Get("Authorization"), "Basic ") {
			t.Fatalf("missing injected Basic auth")
		}
		if req.Header.Get("Cookie") != "" || req.Header.Get("Proxy-Authorization") != "" {
			t.Fatalf("client credentials leaked upstream: %v", req.Header)
		}
		resp := registryResponse(req, http.StatusOK, `<html><a href="https://packages.redhat.com/api/pulp-content/pkg.whl">wheel</a><a href='/lightwell/python/validated/files/sdist.tar.gz'>sdist</a></html>`)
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
		{http.MethodGet, "/packages-redhat/lightwell/../api/pypi/pkg", http.StatusNotFound},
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
