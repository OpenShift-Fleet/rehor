//go:build tools

// Pin build-time Go tools so cachi2 gomod prefetch includes them in the
// local module cache. Without this, `go install sigs.k8s.io/kustomize/...@vX`
// inside a hermetic Konflux build cannot resolve the module offline.
package tools

import (
	_ "sigs.k8s.io/kustomize/kustomize/v5"
)
