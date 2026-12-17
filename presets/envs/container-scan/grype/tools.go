//go:build tools

// Pin grype so Hermeto's gomod prefetch ({"type":"gomod","path":
// "dev-bot/presets/envs/container-scan/grype"} in the instance
// prefetch-input) fetches this exact module graph into the local module
// cache. The container-scan preset builds the binary from this module
// instead of downloading the prebuilt upstream archive: the pinned modules
// are canonical Go-registry artifacts with truthful SBOM/provenance, while
// the release tarball surfaces as a pkg:generic download_url source that
// Conforma's registry-standard policy rejects.
package tools

import (
	_ "github.com/anchore/grype/cmd/grype"
)
