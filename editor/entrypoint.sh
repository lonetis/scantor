#!/bin/sh
# Entrypoint of the scantor-editor image (docs/editor.md §2.4). It replaces the
# official image's fixuid entrypoint, which needs setuid and therefore fails with
# no-new-privileges and a read-only rootfs. The container always runs as 1000:1000.
set -eu
umask 022

data="$HOME/.local/share/code-server"
mkdir -p "$data/Machine" "$data/User"
# Rewritten on every start, so users cannot weaken the machine settings permanently.
cp /opt/scantor/editor/machine-settings.json "$data/Machine/settings.json"
[ -f "$HOME/.bashrc" ] || cp /etc/skel/.bashrc "$HOME/.bashrc"
[ -f "$HOME/.profile" ] || cp /etc/skel/.profile "$HOME/.profile"
# The Go connector's dependencies from the image into the persistent module cache, so gopls and
# builds of scaffolded tasks resolve them without network. Files already there are kept.
if ! { mkdir -p "$GOMODCACHE" && cp -R --update=none /opt/scantor/gomodcache/. "$GOMODCACHE/"; }; then
  echo "scantor-editor: could not seed $GOMODCACHE; Go modules are downloaded on first use" >&2
fi

# Group workspaces (docs/editor.md §2.4, §4): the orchestrator mounts one folder per group of the user
# below $SCANTOR_GROUP_WORKSPACES (a root-owned tmpfs, so nothing else appears there). With at least one,
# a multi-root workspace lists the personal workspace and every group folder; it is rewritten on every
# start, so it always matches the mounts. Workspace trust is kept per folder path: trusting this window
# trusts all of its folders at once (a folder opened on its own is asked about separately). The
# orchestrator passes it as the default folder and lands on it (?workspace=); the path is
# EDITOR_WORKSPACE_FILE of orchestrator/server/services/editor/sessions.ts.
workspace_file="$HOME/.local/share/scantor/scantor.code-workspace"
groups_root="${SCANTOR_GROUP_WORKSPACES:-}"
case "$groups_root" in
  *[!A-Za-z0-9/._-]*) groups_root="" ;;
esac
folders=""
if [ -n "$groups_root" ] && [ -d "$groups_root" ]; then
  for dir in "$groups_root"/*/; do
    [ -d "$dir" ] || continue
    name=$(basename "$dir")
    # Group names are slugs; anything else is no group mount and never reaches the JSON.
    case "$name" in
      "" | -* | *- | *[!a-z0-9-]*) continue ;;
    esac
    folders="$folders,
    { \"name\": \"$name\", \"path\": \"$groups_root/$name\" }"
  done
fi
if [ -n "$folders" ]; then
  mkdir -p "${workspace_file%/*}"
  # "personal workspace" contains a space, so it never equals a group name.
  printf '{\n  "folders": [\n    { "name": "personal workspace", "path": "%s" }%s\n  ],\n  "settings": {}\n}\n' \
    "$HOME/workspace" "$folders" > "$workspace_file.tmp"
  mv -f "$workspace_file.tmp" "$workspace_file"
else
  rm -f "$workspace_file"
fi

exec /usr/bin/code-server "$@"
