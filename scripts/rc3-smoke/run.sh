#!/bin/sh
# Linux. Run from the checkout after pnpm check. Never use the user's profile, credentials or repository.
set -eu
cd "$(dirname "$0")/../.."
root=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive=$(npm pack --ignore-scripts --silent --pack-destination "$work")
cd "$work"
npm install --ignore-scripts --no-audit --no-fund --save-exact @deepseek-ai/dsh@0.3.0-rc.3 "./$archive"
cp -R "$root/scripts/rc3-smoke" node_modules/dsh-superagent-rc3-smoke
cat > probe.yml <<'YAML'
- insert:
    - id: dsh-superagent-rc3-smoke
      name: dsh-superagent-rc3-smoke
YAML
name=superagent-smoke-$$
profile=$work/home/.dsh/profiles/$name
mkdir -p "$profile" repo tmp
# The separate memory probe imports TypeScript. Resolve it against the same installed packages as the built bundle.
cp -R node_modules/dsh-superagent memory
cp -R "$root/scripts/dsh-superagent" "$root/scripts/memory-smoke" memory/scripts/
cp -R "$root/src" memory/
printf 'private\n' > home/sentinel
cat > "$profile/package.json" <<'JSON'
{
  "name": "dsh-profile-web", "private": true, "dependencies": {},
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-superagent"] } }
}
JSON
printf '[]\n' > "$profile/cordis.yml"
cat > "$profile/cordis.patch.yml" <<YAML
- id: dsh-superagent
  config:
    stateDir: "$work/home/state"
    repositories:
      - id: second
        name: Second
YAML
cd repo
# The web server prints a private login URL. Only forward the probe's own messages.
result=0
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$work/home" TMPDIR="$work/tmp" DSH_HOME="$work/home/.dsh" DSH_TELEMETRY_DISABLED=1 \
  DSH_MEMORY_SMOKE_PROVIDER=superagent-fixture DSH_MEMORY_SMOKE_MODEL=local \
  SMOKE_PROFILE="$name" SMOKE_SCRIPT="$work/memory/scripts/dsh-superagent" \
  CHECK_MANAGED="${CHECK_MANAGED:-0}" MOCK_TOKEN=sentinel \
  timeout -k 5 60 node --experimental-transform-types "$work/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile "$name" \
    --patch "$work/probe.yml" --no-open --port 0 > "$work/log" 2>&1 || result=$?
grep '^SMOKE ' "$work/log" || true
if [ "$result" != 0 ] || ! grep -q '^SMOKE completed$' "$work/log" || ! grep -q 'Memory smoke report: .*success=true' "$work/log"; then
  echo "DSH smoke failed (host exit $result)" >&2
  exit 1
fi
echo "SMOKE passed including memory capture and consolidation with a local adapter"
