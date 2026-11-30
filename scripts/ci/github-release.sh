# shellcheck shell=bash
# Source after obtaining the read token as an unexported variable.
mc_github_request() {
  local response
  [[ "${mc_read_token:-}" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
  response="$(printf 'Authorization: Bearer %s\n' "$mc_read_token" |
    curl --disable --silent --show-error --noproxy '*' --proto '=https' --no-location \
      --connect-timeout 5 --max-time 15 --max-filesize 65536 --header @- \
      -H 'Accept: application/vnd.github+json' -H 'Cache-Control: no-cache' \
      --write-out $'\n%{http_code}' "https://api.github.com/repos/Arcanada-one/model-connector/$1")" &&
    [[ "$response" == *$'\n200' ]] || return 1
  printf '%s' "${response%$'\n200'}"
}

mc_live_main() {
  mc_github_request git/ref/heads/main | python3 scripts/ci/read-main-tip.py
}
