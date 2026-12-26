#!/bin/sh
# SPDX-FileCopyrightText: Atlas Engineer LLC
# SPDX-License-Identifier: BSD-3-Clause
#
# Make the Firefox installation that Nyxt drives.
#
# Usage: install.sh [FIREFOX-DIRECTORY [TARGET-DIRECTORY]]
#
# The target contains copies of the Firefox launchers and symbolic links to
# every other file of FIREFOX-DIRECTORY. Firefox finds libxul and omni.ja
# next to the launcher, so the target shares them with the normal Firefox.
# Only the target contains the autoconfig file, the policies and the bridge.
# Run the script again after an update of Firefox.

set -eu

firefox=${1:-/usr/pkg/lib/firefox}
target=${2:-/usr/local/lib/nyxt-gecko}
source=$(cd "$(dirname "$0")" && pwd)

if [ ! -x "$firefox/firefox" ]; then
    echo "install.sh: no Firefox in $firefox" >&2
    exit 1
fi

mkdir -p "$target"

# Remove the links of an older installation. Keep the files of this script.
find "$target" -type l -exec rm -f {} +

link_tree() {
    # Link every entry of $1 into $2. Directories that this script fills are
    # made as real directories.
    for entry in "$1"/* "$1"/.[!.]*; do
        [ -e "$entry" ] || continue
        name=$(basename "$entry")
        case "$2/$name" in
            *.pre-*)
                # Backups of a hand-built library are not part of Firefox.
                ;;
            "$target/firefox"|"$target/firefox-bin")
                cp -p "$entry" "$2/$name" ;;
            "$target/defaults"|"$target/defaults/pref"|"$target/distribution")
                mkdir -p "$2/$name"
                link_tree "$entry" "$2/$name" ;;
            *)
                if [ ! -e "$2/$name" ]; then
                    ln -s "$entry" "$2/$name"
                fi ;;
        esac
    done
}

mkdir -p "$target/defaults/pref" "$target/distribution"
link_tree "$firefox" "$target"

install -m 644 "$source/defaults/pref/autoconfig.js" "$target/defaults/pref/autoconfig.js"
install -m 644 "$source/nyxt-gecko.cfg" "$target/nyxt-gecko.cfg"
install -m 644 "$source/distribution/policies.json" "$target/distribution/policies.json"
rm -rf "$target/bridge"
mkdir -p "$target/bridge"
for file in "$source"/bridge/*; do
    install -m 644 "$file" "$target/bridge/"
done

echo "Installed the Nyxt Firefox in $target."
