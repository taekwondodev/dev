#!/bin/sh
set -eu

manifest_url=https://raw.githubusercontent.com/taekwondodev/dev/main/package.json
skills_package=git:github.com/taekwondodev/skills
bridge=npm:pi-claude-bridge

git_base=${DEV_INSTALL_GIT_BASE:-https://github.com/taekwondodev}
teca_repo=${DEV_TECA_REPO:-taekwondodev/teca}
teca_asset=teca-darwin-arm64.tar.gz
teca_sums=SHA256SUMS.txt
teca_skip_image=${DEV_SKIP_TECA_IMAGE:-0}
destination=${DEV_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/dev}
bin_dir=${DEV_BIN_DIR:-$HOME/.local/bin}
completed=
teca_tmp=
active_teca=
teca_linked=0

case $destination in
  /*) ;;
  *) destination=$PWD/$destination ;;
esac
case $bin_dir in
  /*) ;;
  *) bin_dir=$PWD/$bin_dir ;;
esac
bin_link=$bin_dir/dev
teca_bin_dir=$destination/.dev/bin
teca_bin=$teca_bin_dir/teca
teca_link=$bin_dir/teca

cleanup() {
  if [ -n "$teca_tmp" ] && [ -d "$teca_tmp" ]; then
    rm -rf "$teca_tmp"
  fi
}
trap cleanup EXIT INT TERM

say() {
  printf '%s\n' "$*"
}

step() {
  printf '\n==> %s\n' "$*"
}

record() {
  completed="$completed
  - $*"
}

fail() {
  printf '\ndev install stopped: %s\n' "$*" >&2
  if [ -n "$completed" ]; then
    printf 'Already done:%s\n' "$completed" >&2
    printf 'Finish the remaining steps by hand, in the order main runs them in https://github.com/taekwondodev/dev/blob/main/scripts/install.sh\n' >&2
  fi
  exit 1
}

run() {
  label=$1
  shift
  "$@" || fail "$label failed."
}

version_at_least() {
  awk -v have="$1" -v need="$2" 'BEGIN {
    split(have, h, "."); split(need, n, ".")
    for (i = 1; i <= 3; i++) {
      if (h[i] + 0 > n[i] + 0) exit 0
      if (h[i] + 0 < n[i] + 0) exit 1
    }
    exit 0
  }'
}

writable_or_creatable() {
  dir=$1
  while [ ! -e "$dir" ]; do
    dir=$(dirname "$dir")
  done
  [ -d "$dir" ] && [ -w "$dir" ]
}

has_terminal() {
  ( : <>/dev/tty ) 2>/dev/null
}

check_prerequisites() {
  step 'Checking prerequisites'
  problems=
  if [ "$(uname -s)" != Darwin ]; then
    problems="$problems
  - This installer supports macOS only."
  fi

  manifest=$(curl -fsSL "$manifest_url") || fail "cannot read dev's package.json from $manifest_url. Check the network connection and run the installer again. Nothing was changed."
  node_minimum=$(printf '%s\n' "$manifest" | sed -n 's/^ *"node": *">=\([0-9][0-9.]*\)".*/\1/p')
  [ -n "$node_minimum" ] || fail "dev's package.json does not state its Node minimum as \">=VERSION\", so this installer cannot check Node. Nothing was changed."
  if ! command -v node >/dev/null 2>&1; then
    problems="$problems
  - Node $node_minimum or newer is missing. Install the official macOS package from https://nodejs.org/en/download (avoids Homebrew's slower dynamically linked Node build)"
  else
    node_version=$(node --version)
    node_version=${node_version#v}
    case $node_version in
      *-*) node_supported=false ;;
      *) version_at_least "$node_version" "$node_minimum" && node_supported=true || node_supported=false ;;
    esac
    if [ "$node_supported" = false ]; then
      problems="$problems
  - Node $node_minimum or newer, as a stable release, is required, found $node_version. Update it from https://nodejs.org/en/download"
    fi
    if ! command -v npm >/dev/null 2>&1; then
      problems="$problems
  - npm is missing. npm ships with Node: reinstall Node from https://nodejs.org/en/download"
    fi
  fi

  if ! xcode-select -p >/dev/null 2>&1; then
    problems="$problems
  - The Xcode Command Line Tools are missing. Install them with: xcode-select --install"
  fi
  if ! command -v git >/dev/null 2>&1; then
    problems="$problems
  - git is missing. It comes with the Xcode Command Line Tools: xcode-select --install"
  fi

  if [ -n "${TECA_BIN:-}" ]; then
    case $TECA_BIN in
      /*)
        if [ ! -f "$TECA_BIN" ] || [ ! -x "$TECA_BIN" ]; then
          problems="$problems
  - TECA_BIN=\"$TECA_BIN\" is not an executable file. Fix TECA_BIN or unset it to download teca automatically."
        fi
        ;;
      *)
        problems="$problems
  - TECA_BIN=\"$TECA_BIN\" must be an absolute path. Fix TECA_BIN or unset it to download teca automatically."
        ;;
    esac
  else
    if [ "$(uname -m)" != arm64 ]; then
      problems="$problems
  - teca prebuilt releases require Apple Silicon (arm64). Set TECA_BIN to a local teca binary if building manually."
    fi
    if ! command -v gh >/dev/null 2>&1; then
      problems="$problems
  - gh (GitHub CLI) is missing. Install it from https://cli.github.com and run gh auth login so the installer can download teca, or set TECA_BIN to an existing teca binary."
    elif ! gh auth status >/dev/null 2>&1; then
      problems="$problems
  - gh is not authenticated. Run gh auth login so the installer can download teca from $teca_repo, or set TECA_BIN to an existing teca binary."
    fi
  fi

  if [ -e "$destination" ] || [ -L "$destination" ]; then
    problems="$problems
  - $destination already exists. This installer sets up a new Mac only. To update an existing dev checkout, run dev update; to install elsewhere, set DEV_DIR to a new path."
  fi
  if ! writable_or_creatable "$bin_dir"; then
    problems="$problems
  - Cannot link the dev command into $bin_dir because it is not writable. Fix permissions or set DEV_BIN_DIR to a writable directory in PATH."
  elif [ -e "$bin_link" ] || [ -L "$bin_link" ]; then
    problems="$problems
  - $bin_link already exists. Remove it first, or set DEV_BIN_DIR to another directory."
  fi

  [ -z "$problems" ] || fail "fix these and run the installer again. Nothing was changed.$problems"
}

install_teca() {
  if [ -n "${TECA_BIN:-}" ]; then
    active_teca=$TECA_BIN
    step "Using existing teca at $active_teca"
    record "using existing TECA_BIN at $active_teca"
    return 0
  fi

  step "Installing teca from $teca_repo"
  teca_tag=$(gh release view --repo "$teca_repo" --json tagName --jq .tagName) || fail "cannot resolve latest teca release from $teca_repo. Publish a release with scripts/release.sh in teca or check gh access."
  [ -n "$teca_tag" ] || fail "empty release tag returned for $teca_repo."

  teca_tmp=$(mktemp -d "${TMPDIR:-/tmp}/dev-teca-install.XXXXXX")
  run "download teca $teca_tag" gh release download "$teca_tag" --repo "$teca_repo" --pattern "$teca_asset" --pattern "$teca_sums" --dir "$teca_tmp"

  [ -f "$teca_tmp/$teca_asset" ] || fail "release $teca_tag is missing $teca_asset."
  [ -f "$teca_tmp/$teca_sums" ] || fail "release $teca_tag is missing $teca_sums."

  expected_sum=$(awk -v f="$teca_asset" '$2 == f || $2 == ("*" f) { print $1; exit }' "$teca_tmp/$teca_sums")
  printf '%s\n' "$expected_sum" | grep -Eq '^[0-9a-fA-F]{64}$' || fail "$teca_sums does not contain a valid SHA256 for $teca_asset."
  actual_sum=$(shasum -a 256 "$teca_tmp/$teca_asset" | awk '{ print $1 }')
  expected_lower=$(printf '%s\n' "$expected_sum" | tr '[:upper:]' '[:lower:]')
  actual_lower=$(printf '%s\n' "$actual_sum" | tr '[:upper:]' '[:lower:]')
  [ "$actual_lower" = "$expected_lower" ] || fail "SHA256 mismatch for $teca_asset (expected $expected_lower, got $actual_lower)."

  archive_entries=$(tar -tzf "$teca_tmp/$teca_asset" | LC_ALL=C sort | tr '\n' ' ')
  [ "$archive_entries" = "sandboxd teca " ] || fail "unexpected files in $teca_asset: $archive_entries"

  mkdir -p "$teca_tmp/extract"
  run "extract $teca_asset" tar -xzf "$teca_tmp/$teca_asset" -C "$teca_tmp/extract"
  [ -f "$teca_tmp/extract/teca" ] && [ ! -L "$teca_tmp/extract/teca" ] || fail "extracted teca is not a regular file."
  [ -f "$teca_tmp/extract/sandboxd" ] && [ ! -L "$teca_tmp/extract/sandboxd" ] || fail "extracted sandboxd is not a regular file."
  chmod 0755 "$teca_tmp/extract/teca" "$teca_tmp/extract/sandboxd"

  codesign --verify --strict "$teca_tmp/extract/teca" || fail "teca code signature verification failed."
  codesign --verify --strict "$teca_tmp/extract/sandboxd" || fail "sandboxd code signature verification failed."
  codesign -d --entitlements - "$teca_tmp/extract/teca" 2>/dev/null | grep -q com.apple.security.virtualization || fail "teca binary is missing com.apple.security.virtualization entitlement."

  mkdir -p "$teca_bin_dir"
  cp -p "$teca_tmp/extract/sandboxd" "$teca_bin_dir/.sandboxd.new"
  cp -p "$teca_tmp/extract/teca" "$teca_bin_dir/.teca.new"
  printf '%s\n' "$teca_tag" > "$teca_bin_dir/.teca.version.new"
  mv -f "$teca_bin_dir/.sandboxd.new" "$teca_bin_dir/sandboxd"
  mv -f "$teca_bin_dir/.teca.new" "$teca_bin"
  mv -f "$teca_bin_dir/.teca.version.new" "$teca_bin_dir/teca.version"

  mkdir -p "$bin_dir"
  if [ ! -e "$teca_link" ] && [ ! -L "$teca_link" ]; then
    run "link $teca_link" ln -s "$teca_bin" "$teca_link"
    teca_linked=1
  fi
  active_teca=$teca_bin
  rm -rf "$teca_tmp"
  teca_tmp=
  say "Installed teca $teca_tag at $teca_bin"
  record "teca $teca_tag installed at $teca_bin"
}

ensure_teca_image() {
  if [ "$teca_skip_image" = 1 ]; then
    return 0
  fi

  doctor_json=$("$active_teca" doctor --json 2>/dev/null || true)
  image_action=$(node -e '
    const raw = process.argv[1] ?? "";
    try {
      const report = JSON.parse(raw);
      const checks = Array.isArray(report.checks) ? report.checks : [];
      const images = checks.find(c => c && c.name === "images");
      if (images && images.summary !== "no Golden Images installed") {
        process.stdout.write("ready");
        process.exit(0);
      }
      const xcode = checks.find(c => c && c.name === "xcode");
      process.stdout.write(xcode && xcode.status === "ok" ? "build-default" : "build-base");
    } catch {
      process.stdout.write("unknown");
    }
  ' "$doctor_json")

  if [ "$image_action" = unknown ]; then
    existing_profiles=$("$active_teca" profiles 2>/dev/null | sed '/^[[:space:]]*$/d' || true)
    if [ -n "$existing_profiles" ]; then
      image_action=ready
    elif [ -d /Applications/Xcode.app ]; then
      image_action=build-default
    else
      image_action=build-base
    fi
  fi

  case $image_action in
    ready)
      step 'teca Golden Image already ready'
      ;;
    build-default)
      step 'Building teca Golden Image (default profile with Xcode; first-time setup)'
      run 'teca image build' "$active_teca" image build
      record 'teca Golden Image built (default)'
      ;;
    build-base)
      step 'Building teca Golden Image (base profile; first-time setup)'
      run 'teca image build --profile base' "$active_teca" image build --profile base
      record 'teca Golden Image built (base)'
      ;;
  esac
}

install_dev() {
  step "Cloning dev and its dev-foundation submodule into $destination"
  mkdir -p "$(dirname "$destination")"
  run "git clone of $git_base/dev" git clone --branch main --recurse-submodules -- "$git_base/dev" "$destination"
  record "dev cloned with vendor/dev-foundation into $destination"
  cd "$destination"

  step 'Installing dev and dev-foundation dependencies'
  run 'npm ci --ignore-scripts' npm ci --ignore-scripts
  run 'npm --prefix vendor/dev-foundation ci --ignore-scripts' npm --prefix vendor/dev-foundation ci --ignore-scripts
  run 'npm --prefix vendor/dev-foundation run hydrate:model-data' npm --prefix vendor/dev-foundation run hydrate:model-data

  install_teca

  run 'npm run setup' npm run setup
  run "create $bin_dir" mkdir -p "$bin_dir"
  run "link $bin_link" ln -s "$destination/src/launcher.mjs" "$bin_link"
  record "dev set up, runtime bundle built, and $bin_link linked"
}

offer_bridge() {
  step "Optional: $bridge"
  if ! has_terminal; then
    say "No terminal to ask, so $bridge was not installed. Install it later with: node $destination/scripts/pi-packages.ts install $bridge"
    return 0
  fi
  printf 'Install %s? It lets Pi use Claude through Claude Code and runs Claude Code with its own configuration in every Pi session, see https://github.com/taekwondodev/dev/blob/main/SECURITY.md [y/N] ' "$bridge" >/dev/tty
  IFS= read -r answer </dev/tty || answer=
  case $answer in
    y | Y | yes | Yes | YES)
      run "install Pi package $bridge" node scripts/pi-packages.ts install "$bridge"
      record "Pi package $bridge installed"
      ;;
    *)
      say "Skipped $bridge. Install it later with: node $destination/scripts/pi-packages.ts install $bridge"
      ;;
  esac
}

install_skills() {
  step 'Installing the skill library as a Pi package'
  run "install Pi package $skills_package" node scripts/pi-packages.ts install "$skills_package"
  record "Pi package $skills_package installed"
}

main() {
  check_prerequisites
  install_dev
  ensure_teca_image
  offer_bridge
  install_skills
  step 'dev is installed and ready'
  say "Checkout: $destination"
  say "Command: $bin_link"
  say "Sandbox: $active_teca"
  if [ "$teca_linked" -eq 1 ]; then
    say "Teca link: $teca_link"
  fi
  case :$PATH: in
    *":$bin_dir:"*) ;;
    *) say "Add $bin_dir to PATH so your shell finds the dev command." ;;
  esac
  say 'Open a new terminal, then run dev from any Git project.'
}

main "$@" </dev/null
