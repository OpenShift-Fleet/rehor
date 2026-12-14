package executor

import (
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"regexp"
	"strings"
)

const (
	lightwellGatewayPrefix = "/packages-redhat/"
	lightwellUpstream      = "https://packages.redhat.com"
	maxLightwellIndexBytes = 8 << 20
)

var lightwellAllowedPath = regexp.MustCompile(`^/(?:lightwell/python/validated(?:/.*)?|api/pypi(?:/.*)?|api/pulp-content(?:/.*)?)$`)

type lightwellCredentials struct {
	username string
	token    string
}

func (c lightwellCredentials) configured() bool { return c.username != "" || c.token != "" }
func (c lightwellCredentials) complete() bool   { return c.username != "" && c.token != "" }

func newLightwellGateway(next http.Handler, creds lightwellCredentials, transport http.RoundTripper) (http.Handler, error) {
	if creds.configured() && !creds.complete() {
		return nil, errLightwellPartialCredentials
	}
	upstream, _ := url.Parse(lightwellUpstream)
	rewriter := newUpstreamRewrite("/packages-redhat", upstream)
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			outPath := strings.TrimPrefix(r.In.URL.Path, "/packages-redhat")
			outRawPath := ""
			if r.In.URL.RawPath != "" {
				outRawPath = strings.TrimPrefix(r.In.URL.RawPath, "/packages-redhat")
			}
			r.SetURL(upstream)
			r.Out.URL.Path = outPath
			r.Out.URL.RawPath = outRawPath
			r.Out.URL.RawQuery = r.In.URL.RawQuery
			r.Out.Host = upstream.Host
			h := r.Out.Header
			h.Del("Authorization")
			h.Del("Proxy-Authorization")
			h.Del("Cookie")
			h.Del("X-Forwarded-Access-Token")
			h.Del("X-Forwarded-User")
			h.Del("X-Forwarded-Groups")
			h.Del("X-Forwarded-Email")
			h.Del("X-Forwarded-Preferred-Username")
			for k := range h {
				if strings.HasPrefix(k, "X-Auth-Request-") {
					h.Del(k)
				}
			}
			// Let Go's Transport negotiate and decode compression. If an upstream
			// still returns an encoded index body, ModifyResponse fails closed.
			h.Del("Accept-Encoding")
			h.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(creds.username+":"+creds.token)))
		},
		Transport: transport,
		ModifyResponse: func(resp *http.Response) error {
			if err := stripSensitiveResponseHeaders(resp); err != nil {
				return err
			}
			if err := rewriter.rewriteResponse(resp); err != nil {
				return err
			}
			return rewriteLightwellIndexBody(resp)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("lightwell-gateway: method=%s upstream_error class=%s", r.Method, lightwellErrorClass(err))
			http.Error(w, "lightwell upstream request failed", http.StatusBadGateway)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, lightwellGatewayPrefix) {
			next.ServeHTTP(w, r)
			return
		}
		if r.URL.ForceQuery || lightwellRawPathRejected(r.URL.RawPath) {
			http.NotFound(w, r)
			return
		}
		if c := path.Clean(r.URL.Path); c != r.URL.Path && r.URL.Path != c+"/" {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !creds.complete() {
			http.Error(w, "lightwell credentials not configured", http.StatusServiceUnavailable)
			return
		}
		outPath := strings.TrimPrefix(r.URL.Path, "/packages-redhat")
		if !lightwellAllowedPath.MatchString(outPath) {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	}), nil
}

func lightwellRawPathRejected(rawPath string) bool {
	lower := strings.ToLower(rawPath)
	return strings.Contains(lower, "%2f") || strings.Contains(lower, "%5c")
}

func rewriteLightwellIndexBody(resp *http.Response) error {
	if resp.Request != nil && resp.Request.Method == http.MethodHead {
		return nil
	}
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if !strings.Contains(ct, "html") && !strings.Contains(ct, "json") {
		return nil
	}
	encoding := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	if encoding != "" && encoding != "identity" {
		resp.Body.Close()
		return errLightwellEncodedIndex
	}
	resp.Header.Del("Content-Encoding")
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxLightwellIndexBytes+1))
	resp.Body.Close()
	if err != nil || len(body) > maxLightwellIndexBytes {
		return errLightwellIndexTooLarge
	}
	rewritten := rewriteLightwellURLs(body)
	resp.Body = io.NopCloser(bytes.NewReader(rewritten))
	resp.ContentLength = int64(len(rewritten))
	resp.Header.Set("Content-Length", stringLength(len(rewritten)))
	return nil
}

var (
	errLightwellIndexTooLarge      = &lightwellRewriteError{class: "index_too_large", message: "lightwell index response too large"}
	errLightwellEncodedIndex       = &lightwellRewriteError{class: "encoded_index", message: "lightwell index response is encoded"}
	errLightwellPartialCredentials = errors.New("lightwell credentials require both username and token")
)

type lightwellRewriteError struct {
	class   string
	message string
}

func (e *lightwellRewriteError) Error() string { return e.message }

func lightwellErrorClass(err error) string {
	if errors.Is(err, errUnapprovedOrigin) {
		return "unapproved_origin"
	}
	var rewriteErr *lightwellRewriteError
	if errors.As(err, &rewriteErr) {
		return rewriteErr.class
	}
	return gatewayErrorClass(err)
}

func rewriteLightwellURLs(body []byte) []byte {
	repl := []struct{ old, new []byte }{
		{[]byte("https://packages.redhat.com/"), []byte("/packages-redhat/")},
		{[]byte("http://packages.redhat.com/"), []byte("/packages-redhat/")},
		{[]byte(`href="/lightwell/`), []byte(`href="/packages-redhat/lightwell/`)},
		{[]byte(`href='/lightwell/`), []byte(`href='/packages-redhat/lightwell/`)},
		{[]byte(`href="/api/pypi/`), []byte(`href="/packages-redhat/api/pypi/`)},
		{[]byte(`href='/api/pypi/`), []byte(`href='/packages-redhat/api/pypi/`)},
		{[]byte(`href="/api/pulp-content/`), []byte(`href="/packages-redhat/api/pulp-content/`)},
		{[]byte(`href='/api/pulp-content/`), []byte(`href='/packages-redhat/api/pulp-content/`)},
		{[]byte(`"/lightwell/`), []byte(`"/packages-redhat/lightwell/`)},
		{[]byte(`"/api/pypi/`), []byte(`"/packages-redhat/api/pypi/`)},
		{[]byte(`"/api/pulp-content/`), []byte(`"/packages-redhat/api/pulp-content/`)},
	}
	out := body
	for _, r := range repl {
		out = bytes.ReplaceAll(out, r.old, r.new)
	}
	return out
}

func stringLength(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}
