#!/usr/bin/env bash
# Installs the browser half of the per-PR stage QA (#840) on the QA browser host (the server), by hand, as the
# NORMAL user the odroid driver's ssh key logs in as, from a reviewed main checkout:
#   scripts/install-stage-qa-browser.sh [--helpers-only] [<checkout>] (default: the cwd)
#
# Why by hand: this half decides what is trusted (which bot, which floor of cases), so it must come from code a
# human reviewed on main, never from a PR or a runner workspace.
#
# --helpers-only requires an existing provisioned deployment and replaces only the reviewed library.
# It preserves the entry, configuration, toolchain, browser session and temporary directory.
# Installs   ~/hypercal-stage-qa/lib/{stage-qa-browser.py,stage_qa_common.py,stage-smoke.py,stage_onboarding.py}: into a fresh dir
#            and swapped in while holding the browser lock (no QA run is in flight);
#            ~/hypercal-stage-qa/bin/stage-qa-browser: the ssh forced command (sets the browser environment, then
#            runs stage-qa-browser.py with the client's SSH_ORIGINAL_COMMAND, which must be a commit SHA).
# Creates    ~/.config/hypercal-stage-qa/browser.json ONLY if absent (never overwritten);
#            the browser toolchain: agent-browser (pinned, native binary, no node at run time) + its Chrome in
#            ~/hypercal-stage-qa/npm and ~/.agent-browser, and the shared libraries and fonts Chrome needs, unpacked
#            from `apt-get download` debs (no root) into ~/hypercal-stage-qa/chrome-libs: each ONLY if absent;
#            qa-cli (pinned commit, `uv tool`) is re-pinned at that fixed ref on EVERY run, so a run needs
#            network access to git.hyperide.ai.
# Keeps      the previous lib dir as <lib>.bak-<UTC stamp> and the previous entry as <entry>.bak-<stamp>,
#            and prints the one-line rollback command.
# Prints     the authorized_keys line to add (by hand) for the odroid driver's public key.
# Refuses    root, a checkout that is not a git checkout, a layout where a listed file is missing,
#            uncommitted changes to (or untracked) listed files, and a HEAD that is not on origin/main.
set -euo pipefail
# 077 makes every directory this script creates (mkdir -p included) mode 0700, so no explicit mkdir -m is needed.
umask 077

# Fixed on purpose: no environment overrides for what is installed (only $HOME decides where the user-level files
# live). The installer itself runs with the caller's PATH: it is run by hand as the account's own user, whose git,
# npm and uv may live outside the system directories; the forced-command entry gets the fixed SAFE_PATH below.
readonly FORBIDDEN_EUID=0
readonly BROWSER_LOCK_WAIT=60
readonly SAFE_PATH=/usr/local/bin:/usr/bin:/bin
readonly KEY_COMMENT=hypercal-stage-qa-odroid
readonly AGENT_BROWSER_VERSION=0.39.1
readonly QA_CLI_URL=git+https://git.hyperide.ai/ultrabricks/qa-cli
readonly QA_CLI_REF=875b11a0f3965de54e2015d525720008d8926f2f

fail() {
  local code="${2:-2}"
  echo "install-stage-qa-browser: $1" >&2
  exit "$code"
}

((EUID != FORBIDDEN_EUID)) || fail 'run as the normal user, not root (the files belong to the account the forced command runs as)'
[[ "${HOME:-}" == /* && -d "$HOME" ]] || fail 'HOME is not set to an existing absolute directory'

readonly BASE_DIR="$HOME/hypercal-stage-qa"
readonly LIB_DIR="$BASE_DIR/lib"
readonly ENTRY_PATH="$BASE_DIR/bin/stage-qa-browser"
readonly NPM_DIR="$BASE_DIR/npm"
readonly CHROME_LIBS_DIR="$BASE_DIR/chrome-libs"
readonly FONTS_CONF="$BASE_DIR/fonts.conf"
readonly TMP_DIR="$BASE_DIR/tmp"
readonly CONFIG_PATH="$HOME/.config/hypercal-stage-qa/browser.json"
readonly LOCK_FILE="$HOME/.local/state/hypercal-stage-qa/qa.lock"

readonly -a LIB_SOURCES=(
  scripts/stage-qa-browser.py
  scripts/stage_qa_common.py
  scripts/stage-smoke.py
  scripts/stage_onboarding.py
)
readonly INSTALLER_SOURCE=scripts/install-stage-qa-browser.sh
readonly -a REVIEWED_SOURCES=("${LIB_SOURCES[@]}" "$INSTALLER_SOURCE")
# Shared libraries Chrome needs that a minimal server image lacks, and fonts (Chrome cannot render without one).
readonly -a CHROME_DEBS=(
  libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libxkbcommon0 libasound2t64 libgbm1
  libcairo2 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libatspi2.0-0t64 libxres1 libxi6
  libxrender1 libavahi-client3 libavahi-common3 libfontconfig1 libfribidi0 libharfbuzz0b libpixman-1-0 libthai0
  libxcb-render0 libxcb-shm0 libdatrie1 libgraphite2-3 libdbus-1-3 fonts-dejavu-core
)

NEW_LIB=""
NEW_ENTRY=""
NEW_CONFIG=""
NEW_FONTS_CONF=""
HELPERS_BACKUP_PENDING=""
cleanup() {
  if [[ -n "$HELPERS_BACKUP_PENDING" && ! -e "$LIB_DIR" && -d "$HELPERS_BACKUP_PENDING" ]]; then
    mv -T -- "$HELPERS_BACKUP_PENDING" "$LIB_DIR" \
      || echo "install-stage-qa-browser: restore the preserved library at $HELPERS_BACKUP_PENDING" >&2
  fi
  [[ -z "$NEW_LIB" ]] || rm -rf -- "$NEW_LIB"
  [[ -z "$NEW_ENTRY" ]] || rm -f -- "$NEW_ENTRY"
  [[ -z "$NEW_CONFIG" ]] || rm -f -- "$NEW_CONFIG"
  [[ -z "$NEW_FONTS_CONF" ]] || rm -f -- "$NEW_FONTS_CONF"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

HELPERS_ONLY=0
if [[ "${1:-}" == --helpers-only ]]; then
  HELPERS_ONLY=1
  shift
fi
(($# <= 1)) && [[ "${1:-}" != -* ]] \
  || fail 'usage: install-stage-qa-browser.sh [--helpers-only] [<checkout>]'
SRC="$(cd "${1:-$PWD}" && pwd -P)" || fail 'checkout directory not found'

for rel in "${REVIEWED_SOURCES[@]}"; do
  [[ -f "$SRC/$rel" && ! -L "$SRC/$rel" ]] || fail "unknown checkout layout: $rel is missing in $SRC"
done

[[ -e "$SRC/.git" ]] || fail "$SRC is not a git checkout; install from a reviewed main checkout"
git_in_src() { git -C "$SRC" "$@"; }
DIRTY="$(git_in_src status --porcelain -- "${REVIEWED_SOURCES[@]}")" || fail 'git status failed in the checkout'
[[ -z "$DIRTY" ]] || fail "uncommitted or untracked changes to installed files (install only reviewed, committed code):
$DIRTY"
# Only reviewed, merged code: HEAD must be origin/main or an ancestor of it. There is deliberately
# no override; fetch origin and check out main instead.
git_in_src rev-parse --verify --quiet refs/remotes/origin/main >/dev/null \
  || fail 'the checkout has no origin/main ref: install from a checkout of main (git fetch origin)'
SOURCE_REVISION="$(git_in_src rev-parse --verify HEAD)" || fail 'cannot read the checkout revision'
git_in_src merge-base --is-ancestor "$SOURCE_REVISION" refs/remotes/origin/main \
  || fail 'the checkout HEAD is not on origin/main: install only merged, reviewed code'
HEAD_SHA="${SOURCE_REVISION:0:12}"
[[ -f "${BASH_SOURCE[0]}" && ! -L "${BASH_SOURCE[0]}" ]] \
  || fail 'the running installer must be a regular, non-symlink file'
RUNNING_INSTALLER_PATH="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/$(basename -- "${BASH_SOURCE[0]}")"
RUNNING_INSTALLER="$(git_in_src hash-object -- "$RUNNING_INSTALLER_PATH")" || fail 'cannot hash the running installer'
REVIEWED_INSTALLER="$(git_in_src rev-parse "$SOURCE_REVISION:$INSTALLER_SOURCE")" || fail 'the installer is not committed'
[[ "$RUNNING_INSTALLER" == "$REVIEWED_INSTALLER" ]] \
  || fail 'the running installer differs from the reviewed checkout revision'
BRANCH="$(git_in_src branch --show-current || true)"

command -v python3 >/dev/null || fail 'python3 is not installed (the entry runs the browser half with it)'

# Hold the browser lock while swapping: a QA run holds it for its whole life, so the install waits instead
# of swapping stage-smoke.py under a running run.
validate_existing_deployment() {
  # Read the installed configuration through its existing validator. -B prevents writing bytecode into lib.
  # Only the three original helpers are required: this mode upgrades the existing three-file layout.
  python3 -B - "$HOME" "$LIB_DIR" "$ENTRY_PATH" "$CONFIG_PATH" "$LOCK_FILE" <<'PY'
import importlib.util
import os
from pathlib import Path
import stat
import sys

home, library, entry, config_path, lock = map(Path, sys.argv[1:])
uid = os.geteuid()

def existing(path, directory=False, writable=False):
    try:
        info = path.lstat()
    except OSError:
        raise SystemExit(f"install-stage-qa-browser: existing deployment is missing {path.name}") from None
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != uid:
        raise SystemExit(f"install-stage-qa-browser: {path.name} must be an owned, non-symlink {'directory' if directory else 'file'}")
    if not writable and info.st_mode & 0o022:
        raise SystemExit(f"install-stage-qa-browser: {path.name} must not be writable by other users")
    for parent in path.parents:
        if parent == home.parent:
            break
        if (parent.is_symlink() or not parent.is_dir() or parent.stat().st_uid != uid
                or parent.stat().st_mode & 0o022):
            raise SystemExit("install-stage-qa-browser: deployment parents must be owned, non-symlink directories")

existing(library, directory=True)
existing(entry)
existing(config_path)
existing(lock, writable=True)  # The established cross-process lock may be mode 0666.
for name in ("stage-qa-browser.py", "stage_qa_common.py", "stage-smoke.py"):
    existing(library / name)
for path in (library.parent / "npm", library.parent / "chrome-libs", library.parent / "tmp"):
    existing(path, directory=True)
existing(library.parent / "fonts.conf")
if not os.access(entry, os.X_OK):
    raise SystemExit("install-stage-qa-browser: the existing entry must be executable")
sys.path.insert(0, str(library))
spec = importlib.util.spec_from_file_location("stage_qa_installed", library / "stage-qa-browser.py")
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
try:
    config = module.load_config(str(config_path))
    if Path(config.lock_file) != lock:
        raise SystemExit("install-stage-qa-browser: configured browser lock differs from the established lock")
    module.check_provisioned(config)
    selected = Path(config.qa_bin).resolve(strict=True)
    selected_info = selected.stat()
    if selected_info.st_uid not in (0, uid) or selected_info.st_mode & 0o022:
        raise SystemExit("install-stage-qa-browser: the selected QA executable is not trusted")
except Exception:
    raise SystemExit("install-stage-qa-browser: existing configuration or selected QA tool is not provisioned") from None
PY
}

if ((HELPERS_ONLY)); then
  validate_existing_deployment || fail 'helpers-only requires an existing provisioned deployment'
else
  mkdir -p -- "$(dirname "$LOCK_FILE")"
  (
    umask 0
    : >>"$LOCK_FILE"
  )
fi
exec {LOCK_FD}<"$LOCK_FILE"
flock -w "$BROWSER_LOCK_WAIT" "$LOCK_FD" \
  || fail "a QA run holds $LOCK_FILE; nothing was changed, retry when it ends" 75

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_LIB="$LIB_DIR.bak-$STAMP"
BACKUP_ENTRY="$ENTRY_PATH.bak-$STAMP"
[[ ! -e "$BACKUP_LIB" ]] || fail "a backup for $STAMP already exists; retry in a second"
if ((HELPERS_ONLY)); then
  # Revalidate under the same lock used by live QA. The copy uses immutable Git blobs, not mutable worktree files.
  validate_existing_deployment || fail 'the existing deployment changed while waiting for the browser lock'
  NEW_LIB="$(mktemp -d "$LIB_DIR.new.XXXXXX")"
  chmod 0755 "$NEW_LIB"
  for rel in "${LIB_SOURCES[@]}"; do
    git_in_src show "$SOURCE_REVISION:$rel" >"$NEW_LIB/$(basename "$rel")" \
      || fail "cannot read the reviewed helper $rel"
    chmod 0755 "$NEW_LIB/$(basename "$rel")"
  done
  HELPERS_BACKUP_PENDING="$BACKUP_LIB"
  mv -T -- "$LIB_DIR" "$BACKUP_LIB" || fail 'cannot preserve the existing helper library'
  if ! mv -T -- "$NEW_LIB" "$LIB_DIR"; then
    mv -T -- "$BACKUP_LIB" "$LIB_DIR" || fail "helper swap failed; preserved library remains at $BACKUP_LIB"
    HELPERS_BACKUP_PENDING=""
    fail 'helper swap failed; the previous library was restored'
  fi
  HELPERS_BACKUP_PENDING=""
  NEW_LIB=""
  printf 'updated browser stage QA helpers from %s (%s) into %s\n' "$HEAD_SHA" "${BRANCH:-detached}" "$LIB_DIR"
  printf 'kept entry, configuration, toolchain, browser session and temporary directory; backup: %s\n' "$BACKUP_LIB"
  RESTORE="rm -rf -- $(printf '%q' "$LIB_DIR") && mv -T -- $(printf '%q %q' "$BACKUP_LIB" "$LIB_DIR")"
  printf 'rollback: flock -w %q %q bash -c %q\n' "$BROWSER_LOCK_WAIT" "$LOCK_FILE" "$RESTORE"
  exit 0
fi
[[ ! -e "$BACKUP_ENTRY" ]] || fail "a backup for $STAMP already exists; retry in a second"

# ---------------------------------------------------------------- toolchain (each part only when absent)

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    AB_BINARY=agent-browser-linux-x64
    LIB_ARCH=x86_64-linux-gnu
    ;;
  aarch64)
    AB_BINARY=agent-browser-linux-arm64
    LIB_ARCH=aarch64-linux-gnu
    ;;
  *) fail "unsupported architecture $ARCH for agent-browser" ;;
esac
AB_PATH="$NPM_DIR/node_modules/agent-browser/bin/$AB_BINARY"

if [[ ! -x "$AB_PATH" ]]; then
  command -v npm >/dev/null || fail 'npm is not installed (needed once to fetch agent-browser)'
  # Pinned; the package's install script is not needed: the native binary is run directly.
  npm install --prefix "$NPM_DIR" --no-audit --no-fund "agent-browser@$AGENT_BROWSER_VERSION" >&2 \
    || fail 'npm install of agent-browser failed'
  [[ -x "$AB_PATH" ]] || fail "agent-browser installed without $AB_PATH"
fi
if ! compgen -G "$HOME/.agent-browser/browsers/chrome-*/chrome" >/dev/null; then
  "$AB_PATH" install >&2 || fail 'agent-browser could not download its Chrome'
fi
CHROME_PATH="$(compgen -G "$HOME/.agent-browser/browsers/chrome-*/chrome" | sort -V | tail -1 || true)"
[[ -x "$CHROME_PATH" ]] || fail 'no Chrome under ~/.agent-browser/browsers after the install'

command -v uv >/dev/null || fail 'uv is not installed (needed to install qa-cli)'
uv tool install --force --python python3 "$QA_CLI_URL@$QA_CLI_REF" >&2 || fail 'uv tool install of qa-cli failed'
[[ -x "$HOME/.local/bin/qa" ]] || fail 'qa is not in ~/.local/bin after the install (add ~/.local/bin to the account PATH or fix uv tool bin)'

CHROME_LIB_PATH="$CHROME_LIBS_DIR/root/usr/lib/$LIB_ARCH:$CHROME_LIBS_DIR/root/lib/$LIB_ARCH"
missing_libs() { LD_LIBRARY_PATH="$CHROME_LIB_PATH" ldd "$CHROME_PATH" 2>&1 | grep -c 'not found' || true; }
if [[ "$(missing_libs)" != 0 || ! -d "$CHROME_LIBS_DIR/root/usr/share/fonts" ]]; then
  if ! command -v apt-get >/dev/null || ! command -v dpkg-deb >/dev/null; then
    fail 'apt-get and dpkg-deb are needed to unpack the shared libraries Chrome needs'
  fi
  mkdir -p -- "$CHROME_LIBS_DIR/debs" "$CHROME_LIBS_DIR/root"
  (cd "$CHROME_LIBS_DIR/debs" && apt-get download "${CHROME_DEBS[@]}" >&2) || fail 'apt-get download of the Chrome libraries failed'
  for deb in "$CHROME_LIBS_DIR"/debs/*.deb; do dpkg-deb -x "$deb" "$CHROME_LIBS_DIR/root"; done
  [[ "$(missing_libs)" == 0 ]] || fail "Chrome still has missing shared libraries (see: LD_LIBRARY_PATH=$CHROME_LIB_PATH ldd $CHROME_PATH)"
fi

NEW_FONTS_CONF="$(mktemp "$FONTS_CONF.new.XXXXXX")"
cat >"$NEW_FONTS_CONF" <<EOF
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <dir>$CHROME_LIBS_DIR/root/usr/share/fonts/truetype</dir>
  <cachedir>$BASE_DIR/fontcache</cachedir>
  <alias><family>sans-serif</family><prefer><family>DejaVu Sans</family></prefer></alias>
  <alias><family>serif</family><prefer><family>DejaVu Serif</family></prefer></alias>
  <alias><family>monospace</family><prefer><family>DejaVu Sans Mono</family></prefer></alias>
</fontconfig>
EOF
mv -f -- "$NEW_FONTS_CONF" "$FONTS_CONF"
NEW_FONTS_CONF=""

# ---------------------------------------------------------------- config (only if absent)

CONFIG_CREATED=0
if [[ ! -e "$CONFIG_PATH" ]]; then
  mkdir -p -- "$(dirname "$CONFIG_PATH")"
  NEW_CONFIG="$(mktemp "$CONFIG_PATH.new.XXXXXX")"
  cat >"$NEW_CONFIG" <<'JSON'
{
  "username": "HyperCalendarStageBot",
  "deny_usernames": ["HyperCalendarBot"],
  "qa_bin": "~/.local/bin/qa",
  "python": "python3",
  "lock_file": "~/.local/state/hypercal-stage-qa/qa.lock",
  "lock_max_wait": 2700,
  "state_dir": "~/.local/state/hypercal-stage-qa",
  "min_cases": 5,
  "required_cases": ["start", "ping", "today-read-only-calendar", "simple-intent-phrase", "validation-search-without-query"]
}
JSON
  chmod 0600 "$NEW_CONFIG"
  # -n: a config that appeared meanwhile is never overwritten.
  mv -n -- "$NEW_CONFIG" "$CONFIG_PATH"
  CONFIG_CREATED=1
fi

# ---------------------------------------------------------------- lib and entry

mkdir -p -- "$(dirname "$LIB_DIR")" "$(dirname "$ENTRY_PATH")"
mkdir -p -- "$TMP_DIR"
NEW_LIB="$(mktemp -d "$LIB_DIR.new.XXXXXX")"
chmod 0755 "$NEW_LIB"
for rel in "${LIB_SOURCES[@]}"; do
  install -m 0755 "$SRC/$rel" "$NEW_LIB/$(basename "$rel")"
done
NEW_ENTRY="$ENTRY_PATH.new.$$"
# The browser environment lives here, not in the client's command: the forced command ignores everything but
# SSH_ORIGINAL_COMMAND. --no-sandbox: unprivileged user namespaces are restricted by AppArmor on this host, and
# the only page Chrome ever loads is Telegram Web. TMPDIR on disk: this host's /tmp is a shared tmpfs that other jobs
# fill (the first live run died with "CDP WebSocket connect failed: Connection refused" until Chrome got its own dir).
{
  printf '#!/usr/bin/env bash\n'
  printf 'export PATH=%q\n' "$HOME/.local/bin:$SAFE_PATH"
  printf 'export QA_BROWSER_BIN=%q\n' "$AB_PATH"
  printf 'export AGENT_BROWSER_ARGS=--no-sandbox\n'
  printf 'export LD_LIBRARY_PATH=%q\n' "$CHROME_LIB_PATH"
  printf 'export FONTCONFIG_FILE=%q\n' "$FONTS_CONF"
  printf 'export TMPDIR=%q\n' "$TMP_DIR"
  printf 'exec python3 %q/stage-qa-browser.py %s\n' "$LIB_DIR" "\"\${SSH_ORIGINAL_COMMAND-}\""
} >"$NEW_ENTRY"
chmod 0755 "$NEW_ENTRY"

ROLLBACK=()
if [[ -e "$LIB_DIR" ]]; then
  mv -T -- "$LIB_DIR" "$BACKUP_LIB"
  ROLLBACK+=("rm -rf -- $(printf '%q' "$LIB_DIR")" "mv -T -- $(printf '%q %q' "$BACKUP_LIB" "$LIB_DIR")")
else
  ROLLBACK+=("rm -rf -- $(printf '%q' "$LIB_DIR")")
fi
mv -T -- "$NEW_LIB" "$LIB_DIR"
NEW_LIB=""

if [[ -e "$ENTRY_PATH" ]]; then
  cp -p -- "$ENTRY_PATH" "$BACKUP_ENTRY"
  ROLLBACK+=("mv -f -- $(printf '%q %q' "$BACKUP_ENTRY" "$ENTRY_PATH")")
else
  ROLLBACK+=("rm -f -- $(printf '%q' "$ENTRY_PATH")")
fi
mv -f -- "$NEW_ENTRY" "$ENTRY_PATH"
NEW_ENTRY=""

printf 'installed browser stage QA from %s (%s) into %s and %s\n' "$HEAD_SHA" "${BRANCH:-detached}" "$LIB_DIR" "$ENTRY_PATH"
if ((CONFIG_CREATED)); then
  printf 'created %s (review it; it is never overwritten)\n' "$CONFIG_PATH"
else
  printf 'kept the existing %s\n' "$CONFIG_PATH"
fi
printf '\n(1) add this line to ~/.ssh/authorized_keys of this account (by hand; back the file up first), with the public key the\n'
printf 'odroid driver account generated (ssh-keygen -y on the odroid):\n'
printf 'restrict,command="%s" ssh-ed25519 AAAA... %s\n' "$ENTRY_PATH" "$KEY_COMMENT"
ROLLBACK_COMMAND=""
for part in "${ROLLBACK[@]}"; do ROLLBACK_COMMAND+="${ROLLBACK_COMMAND:+ && }$part"; done
printf '\n(2) rollback of this install (config, toolchain and the Telegram session are kept):\n'
printf 'rollback: %s\n' "$ROLLBACK_COMMAND"
