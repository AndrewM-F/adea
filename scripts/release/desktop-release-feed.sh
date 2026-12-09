# shellcheck shell=bash
# Release-feed (Cloudflare R2, S3 API) steps of scripts/release/desktop-release.sh, sourced by it and by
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

# Prints "<size> <sha256>" for the stored <key> (the digest from its sha256 metadata, or "None"
# for an object uploaded without it), or nothing when the feed has no such object. Any other HEAD
# failure (credentials, network, throttling) is not evidence of absence, so it fails.
feed_object_head() { # <key>
  local head err
  if head=$(feed_s3 head-object --key "$1" --query '[ContentLength, Metadata.sha256]' 2>"$work/head.err"); then
    printf '%s\n' "$head" | tr '\t' ' '
    return 0
  fi
  err=$(cat "$work/head.err")
  case "$err" in
    *'(404)'* | *'Not Found'* | *NoSuchKey*) return 0 ;;
  esac
  say "refusing: could not tell whether $1 exists: $err" >&2
  return 1
}

# True only when the stored <key> holds exactly <size> bytes whose SHA-256 is <digest>. An object
# of the same size from an interrupted or different upload is not the staged file: the digest is
# compared from the object's sha256 metadata, or from its downloaded bytes when it has none.
feed_object_matches() { # <key> <size> <digest>
  local head stored_size stored_digest copy="$work/existing-object" actual
  head=$(feed_object_head "$1") || return 1
  [ -n "$head" ] || return 1
  read -r stored_size stored_digest <<<"$head"
  [ "$stored_size" = "$2" ] || return 1
  if [ -n "$stored_digest" ] && [ "$stored_digest" != None ]; then
    [ "$stored_digest" = "$3" ]
    return
  fi
  rm -f "$copy"
  feed_s3 get-object --key "$1" "$copy" >/dev/null || { say "refusing: could not read the existing $1"; return 1; }
  actual=$(sha256 "$copy")
  rm -f "$copy"
  [ "$actual" = "$3" ]
}

# What clients follow to find a release: the channel pointers and Adea's installers. They go up
# only after the release they name has verified from the feed.
feed_live_key() { # <key>
  case "$1" in */channels/* | */install/*) return 0 ;; *) return 1 ;; esac
}

# Uploads one phase of the staged plan, in plan order. `content` is the release itself (immutable
# files, release.json and the ledger); `live` is the channel pointers and installers, uploaded
# after the content verified. An immutable file is written only if absent (If-None-Match), and an
# existing one must already hold the same bytes. Every write stores its SHA-256 as metadata and is
# read back by size and digest.
upload() { # <content|live>
  local phase=${1:?content|live} plan="$out/upload-plan.json" key size digest type cache file put_err
  bun -e '
    const plan = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    for (const o of plan.objects) console.log([o.key, o.size, o.sha256, o.contentType, o.cacheControl].join("\t"))' "$plan" |
    while IFS=$'\t' read -r key rest; do
      if feed_live_key "$key"; then [ "$phase" = live ] || continue; else [ "$phase" = content ] || continue; fi
      printf '%s\t%s\n' "$key" "$rest"
    done > "$work/objects-$phase.tsv"
  say "upload $phase ($(wc -l < "$work/objects-$phase.tsv" | tr -d ' ') objects, in order) to s3://$bucket via R2 S3 API:"
  cut -f1,2 "$work/objects-$phase.tsv" | sed 's/^/  /'
  [ -z "$dry" ] || { say "dry run: nothing uploaded"; return 0; }
  while IFS=$'\t' read -r key size digest type cache; do
    file="$out/$key"
    [ "$(wc -c < "$file" | tr -d ' ')" = "$size" ] && [ "$(sha256 "$file")" = "$digest" ] ||
      { say "refusing: $key changed after staging"; exit 1; }
    if [ "$cache" != no-cache ]; then
      if feed_s3 put-object --key "$key" --body "$file" --content-type "$type" --cache-control "$cache" \
        --metadata "sha256=$digest" --if-none-match '*' >/dev/null 2>"$work/put.err"; then
        say "  uploaded $key"
      else
        put_err=$(cat "$work/put.err")
        case "$put_err" in
          *'(412)'* | *PreconditionFailed*) ;;
          *) say "refusing: upload of $key failed: $put_err"; exit 1 ;;
        esac
        feed_object_matches "$key" "$size" "$digest" ||
          { say "refusing: immutable $key exists with other bytes"; exit 1; }
        say "  exists $key"
        continue
      fi
    else
      feed_s3 put-object --key "$key" --body "$file" --content-type "$type" --cache-control "$cache" \
        --metadata "sha256=$digest" >/dev/null
      say "  uploaded $key"
    fi
    feed_object_matches "$key" "$size" "$digest" || { say "upload of $key did not verify"; exit 1; }
  done < "$work/objects-$phase.tsv"
}

# Puts the published release.json of <app>/<tag> where link_release reads it, when this process
# did not stage it: a retry of an already-published daily runs in a fresh work folder.
feed_fetch_manifest() { # <app> <tag>
  mkdir -p "$out/$1/$2"
  feed_s3 get-object --key "$1/$2/release.json" "$out/$1/$2/release.json" >/dev/null ||
    { say "refusing: could not read the published $1/$2/release.json"; return 1; }
}

# Keeps this run's live objects (the channel pointers and installers) in <dir> instead of
# uploading them: the Daily gate's job uploads them once every required platform has published
# and qualified (adea#290). <dir> gets the live part of the plan and a copy of each file.
hold_live() { # <dir>
  local dir=${1:?dir} key
  rm -rf "$dir" && mkdir -p "$dir"
  bun -e '
    const fs = require("node:fs"), [plan, dir] = process.argv.slice(1)
    const live = (key) => /\/(channels|install)\//.test(key)
    const objects = JSON.parse(fs.readFileSync(plan, "utf8")).objects.filter((o) => live(o.key))
    fs.writeFileSync(dir + "/upload-plan.json", JSON.stringify({ objects }, null, 2) + "\n")
    for (const o of objects) console.log(o.key)' "$out/upload-plan.json" "$dir" |
    while read -r key; do
      mkdir -p "$dir/$(dirname "$key")"
      cp "$out/$key" "$dir/$key"
    done
  say "held $(bun -e 'console.log(require(process.argv[1]).objects.length)' "$dir/upload-plan.json") live objects in $dir"
}

# Builds this run's live plan from held directories, oldest first: a later platform's object
# replaces an earlier one with the same key (the last platform's channel pointer names every
# platform the release carries). Files are checked against their planned size and digest.
merge_held_live() { # <dir>...
  [ "$#" -gt 0 ] || { say "refusing: no held live objects to advance"; return 1; }
  mkdir -p "$out"
  bun -e '
    const fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path")
    const [out, ...dirs] = process.argv.slice(1)
    const merged = new Map()
    for (const dir of dirs) {
      for (const o of JSON.parse(fs.readFileSync(dir + "/upload-plan.json", "utf8")).objects) {
        const bytes = fs.readFileSync(path.join(dir, o.key))
        const digest = crypto.createHash("sha256").update(bytes).digest("hex")
        if (bytes.length !== o.size || digest !== o.sha256) throw new Error("held " + o.key + " changed")
        merged.delete(o.key)
        merged.set(o.key, { object: o, bytes })
      }
    }
    if (!merged.size) throw new Error("no held live objects to advance")
    for (const { object, bytes } of merged.values()) {
      fs.mkdirSync(path.dirname(path.join(out, object.key)), { recursive: true })
      fs.writeFileSync(path.join(out, object.key), bytes)
    }
    const objects = [...merged.values()].map((m) => m.object)
    fs.writeFileSync(out + "/upload-plan.json", JSON.stringify({ objects }, null, 2) + "\n")' "$out" "$@"
}
