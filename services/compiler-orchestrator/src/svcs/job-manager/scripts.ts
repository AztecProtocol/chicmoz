import { READER_NONCE_ENV } from "./backend.js";
import { OUTPUT_LINE_LENGTH } from "./job-output.js";

/**
 * Shell, run in the compile directory: sets COMPILE_DIR and WORKSPACE_ROOT to
 * real paths (WORKSPACE_ROOT: the outermost ancestor up to `repoRoot` whose
 * Nargo.toml has a line opening a workspace table or key; empty if none),
 * refuses a link under COMPILE_DIR named *.nr or Nargo.toml, and a directory
 * link named src or under a src/, then
 * removes every target/ beside a Nargo.toml (regular or link) and both of
 * theirs. `aztec compile` skips nargo while no source is newer than the oldest
 * JSON in ./target, and a clone writes target/ after the sources. Paths are
 * listed before removal, NUL-separated: removing during find's walk would
 * break it.
 */
export const buildOutputCleanup = (repoRoot: string): string =>
  [
    // $(…) drops trailing line feeds, so the line count is checked first.
    `if [ "$(pwd -P | wc -l)" -ne 1 ]; then echo "The compile directory's real path holds a line break"; exit 1; fi`,
    `COMPILE_DIR="$(pwd -P)"`,
    `case "$COMPILE_DIR/" in "${repoRoot}/"*) ;; *) echo "The compile directory is outside the checkout"; exit 1 ;; esac`,
    `WORKSPACE_ROOT=""`,
    `SEARCH_DIR="$COMPILE_DIR"`,
    `while :; do if [ -f "$SEARCH_DIR/Nargo.toml" ] && grep -Eq "^[[:space:]]*(\\\\[[[:space:]]*[\\"']?workspace[\\"']?[[:space:]]*\\\\]|[\\"']?workspace[\\"']?[[:space:]]*[.=])" "$SEARCH_DIR/Nargo.toml"; then WORKSPACE_ROOT="$SEARCH_DIR"; fi; if [ "$SEARCH_DIR" = "${repoRoot}" ] || [ "$SEARCH_DIR" = / ]; then break; fi; SEARCH_DIR="$(dirname "$SEARCH_DIR")"; done`,
    `if find . -type l \\( -name '*.nr' -o -name Nargo.toml -o -xtype d \\( -name src -o -path '*/src/*' \\) \\) -print | grep -q .; then echo "The source tree holds a symbolic link to a source file or directory"; exit 1; fi`,
    `echo "Removing build output committed to the repository..."`,
    `OUTPUT_DIRS_LIST="$(mktemp)"`,
    `find "${repoRoot}" -path "${repoRoot}/.git" -prune -o -name Nargo.toml -printf '%h/target\\0' > "$OUTPUT_DIRS_LIST"`,
    `printf '%s/target\\0' "$COMPILE_DIR" "\${WORKSPACE_ROOT:-$COMPILE_DIR}" >> "$OUTPUT_DIRS_LIST"`,
    `xargs -0 -r rm -rf < "$OUTPUT_DIRS_LIST"`,
    `rm -f "$OUTPUT_DIRS_LIST"`,
  ].join(" && ");

// The one file the reader returns as the artifact.
const ARTIFACT_FILE = "/output/artifact/artifact.json";

// Only the output directories of the compile directory and of the detected
// workspace root, both emptied by buildOutputCleanup.
const FIND_FRESH_ARTIFACTS = `find "$COMPILE_DIR/target" "\${WORKSPACE_ROOT:-$COMPILE_DIR}/target" -maxdepth 1 -type f -name '*.json' -newer "$ARTIFACT_MARKER_FILE" 2>/dev/null | sort -u`;

/**
 * The job's inputs reach the script only as the environment variables
 * GIT_URL, GIT_COMMIT and SUB_PATH; `subPath` decides only whether it enters
 * a sub-path.
 */
export const buildCompileScript = (subPath?: string): string => {
  const cdSubPath = subPath
    ? `cd "/workspace/repo/$SUB_PATH"`
    : "cd /workspace/repo";

  return [
    `set -e`,
    `export RUST_BACKTRACE="\${RUST_BACKTRACE:-1}"`,
    `echo "===INPUTS_START==="`,
    `echo "GIT_URL=$GIT_URL"`,
    `echo "GIT_COMMIT=$GIT_COMMIT"`,
    `echo "SUB_PATH=$SUB_PATH"`,
    `echo "AZTEC_VERSION=$AZTEC_VERSION"`,
    `echo "NARGO_HOME=$NARGO_HOME"`,
    `echo "RUST_BACKTRACE=$RUST_BACKTRACE"`,
    `echo "===INPUTS_END==="`,
    `echo "===STAGE:CLONE==="`,
    `echo "Cloning repository..."`,
    `git clone "$GIT_URL" /workspace/repo`,
    `cd /workspace/repo`,
    `echo "===STAGE:CHECKOUT==="`,
    `echo "Checking out commit: $GIT_COMMIT"`,
    // Ancestry, not object presence: a clone can hold objects no branch
    // reaches. A source is credited to the repository only for a commit its
    // own branches or tags hold, never one only a pull request or fork carries.
    `if [ -z "$(git for-each-ref --count=1 --contains "$GIT_COMMIT" refs/remotes/origin refs/tags 2>/dev/null)" ]; then echo "Commit $GIT_COMMIT is not on a branch or tag of the repository"; exit 1; fi`,
    `git checkout --detach "$GIT_COMMIT"`,
    `if [ "$(git rev-parse HEAD)" != "$GIT_COMMIT" ]; then echo "The checked-out commit is not $GIT_COMMIT"; exit 1; fi`,
    cdSubPath,
    `echo "===STAGE:COMPILE==="`,
    `echo "Compile working directory: $PWD"`,
    `echo "Detected package name before compile: $(awk -F'"' '/^name[[:space:]]*=[[:space:]]*"/ { print $2; exit }' Nargo.toml 2>/dev/null || true)"`,
    buildOutputCleanup("/workspace/repo"),
    `echo "Compiling contract..."`,
    `ARTIFACT_MARKER_FILE="$(mktemp)"`,
    `touch "$ARTIFACT_MARKER_FILE"`,
    `echo "Running compile command: node --no-warnings /usr/src/yarn-project/aztec/dest/bin/index.js compile"`,
    `node --no-warnings /usr/src/yarn-project/aztec/dest/bin/index.js compile`,
    `echo "===STAGE:ARTIFACT_DISCOVERY==="`,
    `echo "Discovering compiled artifact..."`,
    `mkdir -p /output/artifact`,
    `CONTRACT_DIR_NAME="$(basename "$PWD")"`,
    `echo "Contract directory name: $CONTRACT_DIR_NAME"`,
    `ARTIFACT_PATHS="$(${FIND_FRESH_ARTIFACTS})"`,
    `printf "%s\\n" "$ARTIFACT_PATHS" | sed '/^$/d' > /tmp/artifact-paths.txt`,
    `if [ ! -s /tmp/artifact-paths.txt ]; then echo "No compiled artifact found after compile (searched: target/*.json of the compile directory and its workspace root, newer than marker)"; exit 1; fi`,
    `echo "Discovered artifact paths:"`,
    `cat /tmp/artifact-paths.txt`,
    `SELECTED_ARTIFACT_PATH="$(grep "/target/$CONTRACT_DIR_NAME" /tmp/artifact-paths.txt | head -n 1 || true)"`,
    `if [ -z "$SELECTED_ARTIFACT_PATH" ]; then SELECTED_ARTIFACT_PATH="$(head -n 1 /tmp/artifact-paths.txt)"; fi`,
    `echo "Selected artifact path after first pass: $SELECTED_ARTIFACT_PATH"`,
    `echo "Selected artifact transpiled flag after first pass: $(jq -r '.transpiled // "missing"' "$SELECTED_ARTIFACT_PATH" 2>/dev/null || echo "unreadable")"`,
    `if ! jq -e '.transpiled == true' "$SELECTED_ARTIFACT_PATH" >/dev/null 2>&1; then echo "Selected artifact is not transpiled: $SELECTED_ARTIFACT_PATH"; PACKAGE_NAME="$(awk -F'"' '/^name[[:space:]]*=[[:space:]]*"/ { print $2; exit }' Nargo.toml 2>/dev/null || true)"; echo "Workspace root candidate: \${WORKSPACE_ROOT:-"(none)"}"; echo "Package name candidate: \${PACKAGE_NAME:-"(none)"}"; if [ -n "$PACKAGE_NAME" ] && [ -n "$WORKSPACE_ROOT" ]; then echo "Running fallback compile command: node --no-warnings /usr/src/yarn-project/aztec/dest/bin/index.js compile --package $PACKAGE_NAME"; echo "Recompiling from workspace root ($WORKSPACE_ROOT) with --package $PACKAGE_NAME to force postprocessing..."; cd "$WORKSPACE_ROOT" || exit 1; if ! node --no-warnings /usr/src/yarn-project/aztec/dest/bin/index.js compile --package "$PACKAGE_NAME"; then echo "Fallback compile failed"; exit 1; fi; ARTIFACT_PATHS="$(${FIND_FRESH_ARTIFACTS})"; printf "%s\\n" "$ARTIFACT_PATHS" | sed '/^$/d' > /tmp/artifact-paths.txt; if [ ! -s /tmp/artifact-paths.txt ]; then echo "No compiled artifact found after workspace compile"; exit 1; fi; echo "Discovered artifact paths after fallback compile:"; cat /tmp/artifact-paths.txt; SELECTED_ARTIFACT_PATH="$(grep "/target/$CONTRACT_DIR_NAME" /tmp/artifact-paths.txt | head -n 1 || true)"; if [ -z "$SELECTED_ARTIFACT_PATH" ]; then SELECTED_ARTIFACT_PATH="$(head -n 1 /tmp/artifact-paths.txt)"; fi; echo "Selected artifact path after fallback compile: $SELECTED_ARTIFACT_PATH"; echo "Selected artifact transpiled flag after fallback compile: $(jq -r '.transpiled // "missing"' "$SELECTED_ARTIFACT_PATH" 2>/dev/null || echo "unreadable")"; else echo "Skipping fallback compile because package name or workspace root could not be determined"; fi; fi`,
    `if ! jq -e '.transpiled == true' "$SELECTED_ARTIFACT_PATH" >/dev/null 2>&1; then echo "Compiled artifact is still not transpiled: $SELECTED_ARTIFACT_PATH"; exit 1; fi`,
    `cp "$SELECTED_ARTIFACT_PATH" ${ARTIFACT_FILE}`,
    `rm -f "$ARTIFACT_MARKER_FILE"`,
    `echo "Done."`,
  ].join(" && ");
};

// The artifact, gzipped, in base64 lines of OUTPUT_LINE_LENGTH: no log path
// splits or rewrites a line that short, whatever the file's own lines and
// bytes. The check follows: the artifact's sha256, which tells a complete read
// of the job's log from one missing lines (a log store can serve a batch of a
// stream's events after later ones), and its size, so a read that lost or
// repeated lines is never judged too large. Each marker line carries the job's
// nonce, read from the shell variable READER_NONCE_ENV names, exported or not.
// POSIX and BusyBox only: the k8s reader runs on Alpine.
export const buildReaderScript = (): string => {
  const marker = (name: string) => `echo "===${name}:$${READER_NONCE_ENV}==="`;
  return `set -e
ARTIFACT_FILE=${ARTIFACT_FILE}
if [ -L /output ] || [ -L /output/artifact ] || [ -L "$ARTIFACT_FILE" ] || [ ! -f "$ARTIFACT_FILE" ]; then echo "NO_ARTIFACT_FOUND"; exit 1; fi
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
gzip -c < "$ARTIFACT_FILE" > "$WORK/artifact.gz"
ARTIFACT_SHA256=$(sha256sum "$ARTIFACT_FILE")
ARTIFACT_SIZE=$(($(wc -c < "$ARTIFACT_FILE")))
${marker("ARTIFACT_GZIP_BASE64_START")}
base64 -w ${OUTPUT_LINE_LENGTH} "$WORK/artifact.gz"
${marker("ARTIFACT_GZIP_BASE64_END")}
${marker("READER_CHECK_START")}
echo "artifact \${ARTIFACT_SHA256%% *} $ARTIFACT_SIZE"
${marker("READER_CHECK_END")}
`;
};
