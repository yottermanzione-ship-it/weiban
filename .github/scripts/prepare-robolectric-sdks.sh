#!/usr/bin/env bash
set -euo pipefail

# Robolectric uses Maven Local separately from Gradle's dependency cache.
group_path=org/robolectric/android-all-instrumented
target_dir=${1:-"$HOME/.m2/repository/$group_path"}
manifest="$(dirname "$0")/robolectric-sdks.sha512"
repositories=(
  https://maven-central.storage-download.googleapis.com/maven2
  https://repo.maven.apache.org/maven2
)
temporary=''
trap 'if [[ -n "$temporary" ]]; then rm -f -- "$temporary"; fi' EXIT

matches() {
  local file=$1 bytes=$2 digest=$3
  [[ -f "$file" && $(wc -c < "$file") -eq "$bytes" ]] &&
    printf '%s  %s\n' "$digest" "$file" | sha512sum --check --status
}

while read -r version extension bytes digest; do
  filename="android-all-instrumented-$version.$extension"
  directory="$target_dir/$version"
  file="$directory/$filename"
  if matches "$file" "$bytes" "$digest"; then
    echo "Verified cached $filename"
  else
    mkdir -p -- "$directory"
    temporary=$(mktemp "$directory/.download.XXXXXXXX")
    for repository in "${repositories[@]}"; do
      url="$repository/$group_path/$version/$filename"
      if curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --connect-timeout 10 --max-time 90 --max-filesize "$bytes" \
        --retry 1 --retry-delay 2 --retry-max-time 95 --output "$temporary" "$url" &&
        matches "$temporary" "$bytes" "$digest"; then
        mv -f -- "$temporary" "$file"
        temporary=''
        echo "Verified and installed $filename"
        break
      fi
      echo "Could not retrieve a verified $filename from $repository" >&2
    done
    if [[ -n "$temporary" ]]; then
      exit 1
    fi
  fi
done < "$manifest"
