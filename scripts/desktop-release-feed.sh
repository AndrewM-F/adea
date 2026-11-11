# shellcheck shell=bash
# Release-feed (Cloudflare R2, S3 API) steps of scripts/desktop-release.sh, sourced by it and by
# scripts/desktop-release.test.ts. The caller defines `say` and `sha256` and sets bucket, work,
# out and dry, plus CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.

# Whether <sha> is a commit in this repository that carries both installer scripts.
release_has_installers() { # <sha>
  local f
  for f in install.sh install.ps1; do
    git cat-file -e "$1:scripts/$f" 2>/dev/null || return 1
  done
}

feed_s3() {
  AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
    AWS_DEFAULT_REGION=auto AWS_REQUEST_CHECKSUM_CALCULATION=when_required \
    aws s3api "$@" --bucket "$bucket" \
    --endpoint-url "https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" --output text
}

# Prints the stored size of <key>, or nothing when the feed has no such object. Any other HEAD
# failure (credentials, network, throttling) is not evidence of absence, so it fails.
feed_object_size() { # <key>
  local size err
  if size=$(feed_s3 head-object --key "$1" --query ContentLength 2>"$work/head.err"); then
    printf '%s\n' "$size"
    return 0
  fi
  err=$(cat "$work/head.err")
  case "$err" in
    *'(404)'* | *'Not Found'* | *NoSuchKey*) return 0 ;;
  esac
  say "refusing: could not tell whether $1 exists: $err" >&2
  return 1
}

# True only when the stored <key> holds exactly the bytes whose SHA-256 is <digest>: an object of
# the same size from an interrupted or different upload is not the staged file.
feed_object_matches() { # <key> <digest>
  local copy="$work/existing-object" actual
  rm -f "$copy"
  feed_s3 get-object --key "$1" "$copy" >/dev/null || { say "refusing: could not read the existing $1"; return 1; }
  actual=$(sha256 "$copy")
  rm -f "$copy"
  [ "$actual" = "$2" ]
}

# Uploads the staged plan in order: immutable files first (an existing one must already hold the
# same bytes, compared by SHA-256), channel pointers last, each verified by size after the upload.
upload() {
  local plan="$out/upload-plan.json" endpoint existing
  bun -e '
    const plan = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    for (const o of plan.objects) console.log([o.key, o.size, o.sha256, o.contentType, o.cacheControl].join("\t"))' "$plan" > "$work/objects.tsv"
  say "upload plan ($(wc -l < "$work/objects.tsv" | tr -d ' ') objects, in order) to s3://$bucket via R2 S3 API:"
  cut -f1,2 "$work/objects.tsv" | sed 's/^/  /'
  [ -z "$dry" ] || { say "dry run: nothing uploaded"; return 0; }
  while IFS=$'\t' read -r key size digest type cache; do
    file="$out/$key"
    [ "$(wc -c < "$file" | tr -d ' ')" = "$size" ] && [ "$(sha256 "$file")" = "$digest" ] ||
      { say "refusing: $key changed after staging"; exit 1; }
    if [ "$cache" != no-cache ]; then
      existing=$(feed_object_size "$key") || exit 1
      if [ -n "$existing" ]; then
        [ "$existing" = "$size" ] && feed_object_matches "$key" "$digest" ||
          { say "refusing: immutable $key exists with other bytes"; exit 1; }
        say "  exists $key"
        continue
      fi
    fi
    feed_s3 put-object --key "$key" --body "$file" --content-type "$type" --cache-control "$cache" >/dev/null
    [ "$(feed_s3 head-object --key "$key" --query ContentLength)" = "$size" ] || { say "upload of $key did not verify"; exit 1; }
    say "  uploaded $key"
  done < "$work/objects.tsv"
}

# Puts the published release.json of <app>/<tag> where link_release reads it, when this process
# did not stage it: a retry of an already-published daily runs in a fresh work folder.
feed_fetch_manifest() { # <app> <tag>
  mkdir -p "$out/$1/$2"
  feed_s3 get-object --key "$1/$2/release.json" "$out/$1/$2/release.json" >/dev/null ||
    { say "refusing: could not read the published $1/$2/release.json"; return 1; }
}
