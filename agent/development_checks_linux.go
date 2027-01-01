package main

import (
	"context"
	"fmt"
	"io"
	"strings"
)

// Run inside the actual job shell, including for the final repeat. Only
// allowlisted runtime names enter the wrapper. Keep the script's shell
// options and PATH intact. A tool failure must precede any user command.
func developmentCheck(profile string, tools []string, script string) string {
	if (profile != "development" && profile != "development-db") || !(codePackage{TestRuntimes: tools}).validRuntimes() {
		return "echo 'Invalid Development test contract' >&2; exit 125"
	}
	var prefix strings.Builder
	for _, name := range tools {
		probe := map[string]string{
			"node":       "command -v node && node --version",
			"npm":        "command -v npm && npm --version",
			"tsc":        "node -e 'if (!require(\"./package-lock.json\").packages?.[\"node_modules/typescript\"]?.version) process.exit(1)'",
			"go":         "command -v go && go version",
			"python":     "python3 -I -B --version",
			"postgresql": "psql --version",
			"chromium":   `test -x "$ROADMAP_CHROMIUM_BIN" && "$ROADMAP_CHROMIUM_BIN" --version && node -e 'require(process.env.ROADMAP_PLAYWRIGHT_MODULE)'`,
			"blender":    "blender --version",
			"openblas":   "python3 -I -B -c 'import ctypes; ctypes.CDLL(\"libopenblas.so.0\").openblas_get_config'",
		}[name]
		fmt.Fprintf(&prefix, "(%s) </dev/null >/dev/null 2>&1 || { echo '%s runtime_missing: %s' >&2; exit 125; }\n", probe, profile, name)
	}
	return prefix.String() + script
}

func (c *codexLaunch) probeDevelopmentTools(ctx context.Context, pkg codePackage, scratch string) (string, bool) {
	for _, name := range pkg.TestRuntimes {
		code, err := c.checkCommand(ctx, developmentCheck(pkg.Profile, []string{name}, ":"), scratch, io.Discard)
		if code != 0 || err != nil {
			return name, false
		}
	}
	return "", true
}
