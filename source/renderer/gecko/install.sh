#!/bin/sh
# SPDX-FileCopyrightText: Atlas Engineer LLC
# SPDX-License-Identifier: BSD-3-Clause
#
# Make the Firefox installation that is used by Nyxt.
#
# Usage: install.sh [FIREFOX-DIRECTORY [TARGET-DIRECTORY]]
#
# The target directory contains copies of the Firefox launchers and symbolic
# links to all other files of FIREFOX-DIRECTORY. Firefox looks for libxul and
# omni.ja next to the launcher. Because of that, the target directory uses the
# same libxul and omni.ja as the normal Firefox. Only the target directory
# contains the autoconfig file, the policies and the bridge.
#
# Run the script again after Firefox is updated.

set -eu

firefox=${1:-/usr/pkg/lib/firefox}
target=${2:-/usr/local/lib/nyxt-gecko}
source=$(cd "$(dirname "$0")" && pwd)

if [ ! -x "$firefox/firefox" ]; then
    echo "install.sh: cannot find Firefox in $firefox" >&2
    exit 1
fi

mkdir -p "$target"

# Remove the links of an older installation. The files installed by this
# script are kept.
find "$target" -type l -exec rm -f {} +

link_tree() {
    # Link all entries of $1 into $2. Copy the launchers. Make real
    # directories for the directories that this script fills.
    for entry in "$1"/* "$1"/.[!.]*; do
        [ -e "$entry" ] || continue
        name=$(basename "$entry")
        case "$2/$name" in
            *.pre-*)
                # Skip the backups of hand-built libraries, because they are
                # not part of Firefox.
                ;;
            "$target/firefox"|"$target/firefox-bin")
                # A running launcher cannot be overwritten. Therefore a
                # changed launcher is copied to a new file, and the new file
                # is renamed over the old one.
                if ! cmp -s "$entry" "$2/$name"; then
                    cp -p "$entry" "$2/$name.new"
                    mv -f "$2/$name.new" "$2/$name"
                fi ;;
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

echo "The Firefox for Nyxt is installed in $target."
