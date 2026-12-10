package runtimeassets

import _ "embed"

//go:embed cordis.base-clean.yml
var BaseCleanPatchYAML []byte

//go:embed upstream.lock.json
var UpstreamLockJSON []byte
