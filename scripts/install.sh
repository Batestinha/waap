#!/usr/bin/env bash
# The private release publisher stamps these constants from the same commit and image.
# Keep the call at EOF so an incomplete streamed download cannot begin installation.
waap_install() (
  set -euo pipefail
  umask 077
  local tag='@WABP_TAG@' image='@WABP_IMAGE@' manifest_sha='@WABP_MANIFEST_SHA@' compose_sha='@WABP_COMPOSE_SHA@'
  local repo=Batestinha/waap project=waap
  local data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
  local install_dir="${WAAP_INSTALL_DIR:-${WABP_INSTALL_DIR:-}}"
  if [[ -z $install_dir ]]; then
    install_dir="$data_home/waap"
    if [[ -e "$data_home/wabp/.wabp-release" ]]; then
      if [[ -e "$install_dir/.waap-release" ]]; then
        echo 'Both installations exist. Select one with WAAP_INSTALL_DIR.' >&2
        exit 1
      fi
      install_dir="$data_home/wabp"
    fi
  fi
  if [[ -e "$install_dir/.wabp-release" ]]; then
    project=whatsapp-bot-platform
    export WABP_INSTALL_DIR="$install_dir"
  fi
  local marker=.waap-release images=.waap-image.env
  if [[ $project == whatsapp-bot-platform ]]; then
    marker=.wabp-release
    images=.wabp-image.env
  fi
  local scratch engine_os code provider='' existing recorded owner ref
  local -a docker_cmd=(docker) elevate=()
  die() { echo "waap installation: $*" >&2; exit 1; }
  [[ $(uname -s)/$(uname -m) == Linux/x86_64 ]] || die 'this release requires Linux x86-64.'
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $image =~ ^ghcr\.io/batestinha/waap@sha256:[a-f0-9]{64}$ ]] || die 'use install.sh from an immutable waap release.'
  [[ $install_dir == /* ]] || die 'WAAP_INSTALL_DIR must be absolute.'
  export GH_HOST=github.com
  gh auth status --active --hostname github.com >/dev/null 2>&1 || die 'sign in to github.com with gh and a user who can read the waap release.'
  mkdir -p "$install_dir"
  cd "$install_dir"
  install_dir=$(pwd -P)
  exec 9>.install.lock
  flock -n 9 || die 'another waap installation is already running here.'
  scratch=$(mktemp -d "$install_dir/.install.XXXXXXXX")
  trap 'rm -rf -- "$scratch"' EXIT
  if [[ -f "$marker" ]]; then
    read -r recorded < "$marker"
    [[ $recorded =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'invalid installed release marker.'
    if [[ $recorded != "$tag" ]]; then
      gh release download "$recorded" -R "$repo" -p install.sh -D "$scratch"
      flock -u 9
      bash "$scratch/install.sh"
      return
    fi
  elif [[ -e docker-compose.yml || -e "$images" ]]; then
    die "existing Compose configuration in $install_dir; choose an empty install directory."
  fi
  gh release download "$tag" -R "$repo" -D "$scratch" -p docker-compose.yml -p release-manifest.json
  (cd "$scratch"; printf '%s  %s\n' "$manifest_sha" release-manifest.json "$compose_sha" docker-compose.yml | sha256sum --check --status) ||
    die 'release checksum verification failed.'
  if (( EUID != 0 )); then elevate=(sudo); fi
  # The source of /etc/os-release is the host, never the download.
  . /etc/os-release
  provision() {
    local mode=$1 dist=$ID codename pkg
    local -a packages=(docker-compose-plugin)
    [[ $mode == compose ]] || packages+=(docker-ce docker-ce-cli containerd.io)
    case "$dist" in
      ubuntu|debian)
        codename=${VERSION_CODENAME:-}
        [[ $codename =~ ^[a-z][a-z0-9-]+$ ]] || die 'could not determine apt release.'
        "${elevate[@]}" apt-get update -qq
        "${elevate[@]}" apt-get install -y --no-remove ca-certificates curl
        if [[ $mode == compose ]]; then
          # Distribution-packaged Docker should use its matching Compose plugin.
          for pkg in docker-compose-v2 docker-compose-plugin; do
            if apt-cache show "$pkg" >/dev/null 2>&1 && [[ $(apt-cache policy "$pkg") != *'Candidate: (none)'* ]]; then
              "${elevate[@]}" apt-get install -y --no-remove "$pkg"
              return
            fi
          done
        fi
        curl -fsSL "https://download.docker.com/linux/$dist/gpg" -o "$scratch/docker.asc"
        "${elevate[@]}" install -d -m 0755 /etc/apt/keyrings
        "${elevate[@]}" install -m 0644 "$scratch/docker.asc" /etc/apt/keyrings/wabp-docker.asc
        printf 'deb [arch=amd64 signed-by=/etc/apt/keyrings/wabp-docker.asc] https://download.docker.com/linux/%s %s stable\n' "$dist" "$codename" > "$scratch/docker.list"
        if ! apt-cache policy docker-ce | grep -q 'download.docker.com'; then
          "${elevate[@]}" install -m 0644 "$scratch/docker.list" /etc/apt/sources.list.d/wabp-docker.list
        fi
        "${elevate[@]}" apt-get update -qq
        "${elevate[@]}" apt-get install -y --no-remove "${packages[@]}" ;;
      fedora|rhel|almalinux|rocky)
        case "$dist" in almalinux|rocky) dist=rhel ;; esac
        if ! dnf -q repolist --enabled | grep -q '^docker-ce-stable'; then
          if ! command -v curl >/dev/null; then "${elevate[@]}" dnf install -y ca-certificates curl; fi
          curl -fsSL "https://download.docker.com/linux/$dist/docker-ce.repo" -o "$scratch/docker-ce.repo"
          "${elevate[@]}" install -m 0644 "$scratch/docker-ce.repo" /etc/yum.repos.d/wabp-docker-ce.repo
        fi
        "${elevate[@]}" dnf install -y --setopt=obsoletes=0 --setopt=gpgcheck=1 "${packages[@]}" ;;
      *) die "automatic Docker installation supports Ubuntu, Debian, Fedora, RHEL, AlmaLinux and Rocky Linux. Found $dist." ;;
    esac
  }
  if ! command -v docker >/dev/null; then
    provision engine
    "${elevate[@]}" systemctl enable --now docker
  elif docker --version | grep -qi podman; then
    die 'the docker command is a Podman shim; a local Docker Engine is required.'
  fi
  if ! docker info >/dev/null 2>&1; then
    if ! "${elevate[@]}" docker info >/dev/null 2>&1; then
      "${elevate[@]}" systemctl start docker || die 'Docker is installed but its daemon could not start.'
    fi
    docker_cmd=("${elevate[@]}" docker)
  fi
  engine_os=$("${docker_cmd[@]}" info --format '{{.OSType}}/{{.Architecture}}')
  [[ $engine_os == linux/x86_64 || $engine_os == linux/amd64 ]] || die "unsupported Docker daemon $engine_os."
  [[ ${DOCKER_HOST:-unix:///var/run/docker.sock} == unix:///var/run/docker.sock ]] || die 'the standalone broker requires the local system Docker socket.'
  [[ $("${docker_cmd[@]}" context inspect --format '{{.Endpoints.docker.Host}}') == unix:///var/run/docker.sock ]] || die 'select the local system Docker context.'
  if ! "${docker_cmd[@]}" compose version >/dev/null 2>&1; then provision compose; fi
  "${docker_cmd[@]}" compose version >/dev/null || die 'a working Docker Compose plugin is required.'

  existing=$("${docker_cmd[@]}" ps -aq --filter "label=com.docker.compose.project=$project")
  if [[ -z $existing && ! -f "$marker" ]]; then
    [[ -z $("${docker_cmd[@]}" volume ls -q --filter "name=^${project}_") ]] || die 'existing waap volumes belong to a different installation.'
    local network=wabp-integration
    if [[ $project == waap ]]; then network=waap-integration; fi
    [[ -z $("${docker_cmd[@]}" network ls -q --filter "name=^${network}$") ]] || die 'the waap integration network already exists.'
  fi
  for ref in $existing; do
    owner=$("${docker_cmd[@]}" inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$ref")
    [[ -f "$marker" && $owner == "$install_dir" ]] || die 'this Docker host already contains an independently managed waap project.'
  done
  if [[ -e docker-compose.yml ]]; then
    printf '%s  docker-compose.yml\n' "$compose_sha" | sha256sum --check --status || die 'the installed Compose file was modified. Preserving it.'
  fi

  if ! "${docker_cmd[@]}" image inspect "$image" >/dev/null 2>&1 && ! "${docker_cmd[@]}" pull "$image"; then
    # Keep temporary GHCR authentication out of the installation and its containers.
    mkdir "$scratch/auth"
    local github_user token
    github_user=$(gh api user --jq .login)
    if ! gh auth token | "${docker_cmd[@]}" --config "$scratch/auth" login ghcr.io -u "$github_user" --password-stdin >/dev/null 2>&1 ||
       ! "${docker_cmd[@]}" --config "$scratch/auth" pull "$image"; then
      [[ -r /dev/tty ]] || die 'GHCR requires a credential with read:packages for this image.'
      read -rsp 'GitHub token with read:packages: ' token </dev/tty || die 'could not read a GHCR credential.'
      echo >&2
      printf '%s' "$token" | "${docker_cmd[@]}" --config "$scratch/auth" login ghcr.io -u "$github_user" --password-stdin >/dev/null
      unset token
      "${docker_cmd[@]}" --config "$scratch/auth" pull "$image"
    fi
  fi
  # Write the ownership marker first. A retry can finish an interrupted first install.
  printf '%s\n' "$tag" > "$scratch/tag"
  mv -f "$scratch/tag" "$marker"
  mv -f "$scratch/docker-compose.yml" docker-compose.yml
  mv -f "$scratch/release-manifest.json" release-manifest.json
  printf 'WAAP_APPLICATION_IMAGE=%s\nWAAP_OPERATOR_CONSOLE_IMAGE=%s\n' "$image" "$image" > "$scratch/images"
  if [[ $project == waap ]]; then
    printf '%s\n' 'WAAP_SHARED_VOLUME_PREFIX=waap' 'WAAP_INTEGRATION_NETWORK=waap-integration' >> "$scratch/images"
  fi
  mv -f "$scratch/images" "$images"
  local -a compose=("${docker_cmd[@]}" compose -f docker-compose.yml -p "$project")
  [[ ! -f .env ]] || compose+=(--env-file .env)
  compose+=(--env-file "$images")
  # Pin the waap images even if the caller has image overrides in the shell.
  unset WAAP_APPLICATION_IMAGE WAAP_OPERATOR_CONSOLE_IMAGE WABP_APPLICATION_IMAGE WABP_OPERATOR_CONSOLE_IMAGE
  "${compose[@]}" config -q
  "${compose[@]}" pull postgres redis searxng
  "${compose[@]}" up -d --wait --wait-timeout 240 --no-build --pull never postgres redis searxng operator-console lifecycle-broker
  local deadline=$((SECONDS+240)) url
  while (( SECONDS < deadline )); do
    if provider=$("${compose[@]}" exec -T operator-console node -e '
      (async()=>{const origin=(process.env.WABP_CONSOLE_PUBLIC_ORIGINS||"http://localhost:"+(process.env.OPERATOR_CONSOLE_PORT||3100)).split(",")[0];
        const host=new URL(origin).host; const base="http://127.0.0.1:"+(process.env.OPERATOR_CONSOLE_PORT||3100);
        const get=p=>fetch(base+p,{headers:{Host:host}}).then(r=>{if(!r.ok)throw Error();return r.json()});
        if(!(await get("/health")).ok)throw Error();const auth=await get("/api/v1/auth/provider");
        process.stdout.write(origin+"/login "+(auth.setupRequired===true?"setup":"ready"));
      })().catch(()=>process.exit(1));' 2>/dev/null); then break; fi
    sleep 3
  done
  [[ $provider == *' ready' || $provider == *' setup' ]] || die 'console did not become ready; inspect docker compose logs operator-console in the install directory.'
  url=${provider% *}
  echo "waap $tag is ready at $url"
  if [[ $provider == *' setup' ]]; then
    local id started
    id=$("${compose[@]}" ps -q operator-console)
    started=$("${docker_cmd[@]}" inspect -f '{{.State.StartedAt}}' "$id")
    code=$("${compose[@]}" logs --since "$started" --no-color operator-console | sed -n 's/.*with this setup code: \([A-Z0-9-]*\).*/\1/p' | tail -n 1)
    [[ -n $code ]] || die 'owner setup is pending; read the current operator-console setup code in its log.'
    printf 'Owner setup code: %s\n' "$code"
  fi
  echo "Install directory: $install_dir"
)
waap_install "$@"
