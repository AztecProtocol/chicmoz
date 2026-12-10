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
 * GIT_URL, GIT_REF and SUB_PATH; `gitRef` and `subPath` decide only whether it
 * checks out a ref and enters a sub-path.
 */
export const buildCompileScript = (
  gitRef?: string,
  subPath?: string,
): string => {
  const checkoutRef = gitRef
    ? `git checkout "$GIT_REF"`
    : "echo 'Using default branch'";
  const cdSubPath = subPath
    ? `cd "/workspace/repo/$SUB_PATH"`
    : "cd /workspace/repo";
  const sourceRoot = subPath ? `/workspace/repo/$SUB_PATH` : "/workspace/repo";

  return [
    `set -e`,
    `export RUST_BACKTRACE="\${RUST_BACKTRACE:-1}"`,
    `echo "===INPUTS_START==="`,
    `echo "GIT_URL=$GIT_URL"`,
    `echo "GIT_REF=$GIT_REF"`,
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
    gitRef
      ? `echo "Checking out git ref: $GIT_REF"`
      : `echo "Checking out git ref: (default branch)"`,
    checkoutRef,
    `echo "Resolved HEAD: $(git rev-parse HEAD)"`,
    `git rev-parse HEAD > /output/commit_hash`,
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
    `echo "===STAGE:SOURCE_EXTRACTION==="`,
    subPath
      ? `echo "Copying source files from $SUB_PATH (excluding .git)..."`
      : `echo "Copying source files from (repo root) (excluding .git)..."`,
    `mkdir -p /output/source`,
    `SOURCE_ROOT="${sourceRoot}"`,
    `cd "$SOURCE_ROOT"`,
    // Grouped: in this && chain an ungrouped || would also catch any earlier failure.
    `(find . -not -path './.git/*' -not -name '.git' | cpio -pdm /output/source/ 2>/dev/null || cp -r . /output/source/)`,
    `rm -rf /output/source/.git`,
    // Outside /output/source, so no copied entry can stand in for it.
    `rm -rf /output/licences`,
    `mkdir /output/licences`,
    `find /workspace/repo -maxdepth 1 -type f '(' -iname 'LICENSE' -o -iname 'LICENSE.*' -o -iname 'LICENCE' -o -iname 'LICENCE.*' ')' -exec cp {} /output/licences/ ';'`,
    `echo "Done."`,
  ].join(" && ");
};

// One line per source file, {"path":…,"contentBase64":…}, the file's bytes in
// base64 rather than escaped with sed: BusyBox sed misses matches in a line
// that is not valid UTF-8. The licences copied from the repository root follow
// as __repo_root__/<name>. A source path holding a line break, a double quote,
// a backslash or a control character makes the reader fail; a licence named so
// is skipped. The artifact and that listing are printed gzipped, in
// base64 lines of OUTPUT_LINE_LENGTH: no log path splits or rewrites a line
// that short, whatever the files' own lines and bytes. The check, last, holds
// a line per file, in order: its name, its sha256, which tells a complete read
// of the job's log from one missing lines (a log store can serve a batch of a
// stream's events after later ones), and its size, so a read that lost or
// repeated lines is never judged too large. The listing and compression run
// before the artifact's section is printed. Each marker line carries the job's
// nonce, read from the shell variable READER_NONCE_ENV names, exported or not.
// POSIX and BusyBox only: the k8s
// reader runs on Alpine, whose default locale is C.UTF-8, where [[:cntrl:]]
// also matches Unicode controls; LC_ALL=C makes both images match bytes.
export const buildReaderScript = (): string => {
  const marker = (name: string) => `echo "===${name}:$${READER_NONCE_ENV}==="`;
  return `set -e
export LC_ALL=C
${marker("COMMIT_HASH_START")}
cat /output/commit_hash 2>/dev/null || echo ""
${marker("COMMIT_HASH_END")}
ARTIFACT_FILE=${ARTIFACT_FILE}
if [ ! -f "$ARTIFACT_FILE" ] || [ -L "$ARTIFACT_FILE" ]; then echo "NO_ARTIFACT_FOUND"; exit 1; fi
record() {
  printf '{"path":"%s","contentBase64":"' "$1"
  base64 -w 0 < "$2"
  printf '"}\\n'
}
sources() {
  cd /output/source
  LISTED=$(find . -type f \\( -name "*.nr" -o -name "Nargo.toml" \\) -print0 | tr -cd '\\000' | wc -c)
  LINES=$(find . -type f \\( -name "*.nr" -o -name "Nargo.toml" \\) | wc -l)
  if [ "$LISTED" -ne "$LINES" ]; then echo "UNSAFE_SOURCE_PATH" >&2; exit 1; fi
  find . -type f \\( -name "*.nr" -o -name "Nargo.toml" \\) | sort | while read -r f; do
    clean_path=\${f#./}
    case "$clean_path" in *\\\\*|*\\"*|*[[:cntrl:]]*) echo "UNSAFE_SOURCE_PATH" >&2; exit 1 ;; esac
    record "$clean_path" "$f"
  done
  if [ -d /output/licences ]; then
    cd /output/licences
    for f in *; do
      [ -f "$f" ] && [ ! -L "$f" ] || continue
      case "$f" in *\\\\*|*\\"*|*[[:cntrl:]]*) continue ;; esac
      record "__repo_root__/$f" "$f"
    done
  fi
}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
sources > "$WORK/sources"
gzip -c < "$ARTIFACT_FILE" > "$WORK/artifact.gz"
gzip -c < "$WORK/sources" > "$WORK/sources.gz"
ARTIFACT_SHA256=$(sha256sum "$ARTIFACT_FILE")
SOURCES_SHA256=$(sha256sum "$WORK/sources")
ARTIFACT_SIZE=$(($(wc -c < "$ARTIFACT_FILE")))
SOURCES_SIZE=$(($(wc -c < "$WORK/sources")))
${marker("ARTIFACT_GZIP_BASE64_START")}
base64 -w ${OUTPUT_LINE_LENGTH} "$WORK/artifact.gz"
${marker("ARTIFACT_GZIP_BASE64_END")}
${marker("SOURCES_GZIP_BASE64_START")}
base64 -w ${OUTPUT_LINE_LENGTH} "$WORK/sources.gz"
${marker("SOURCES_GZIP_BASE64_END")}
${marker("READER_CHECK_START")}
echo "artifact \${ARTIFACT_SHA256%% *} $ARTIFACT_SIZE"
echo "sources \${SOURCES_SHA256%% *} $SOURCES_SIZE"
${marker("READER_CHECK_END")}
`;
};
