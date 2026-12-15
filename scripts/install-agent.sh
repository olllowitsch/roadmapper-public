#!/bin/bash
# Keep credentials out of xtrace and the environment, including with bash -x.
set +x +a
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
umask 077

fail() { printf 'Roadmapper Agent: %s\n' "$1" >&2; exit 1; }

usage='Usage: install-agent.sh [--input-file ROOT_PRIVATE_FILE] [--ca-file TRUSTED_CA_PEM] WORKSPACE [WORKSPACE ...]'
input_file=
ca_file=
while (( $# )); do
    case "$1" in
        --help) printf '%s\n' "$usage"; exit 0 ;;
        --input-file|--ca-file)
            (( $# >= 2 )) && [[ -n $2 ]] || fail "$usage"
            if [[ $1 == --input-file ]]; then input_file=$2; else ca_file=$2; fi
            shift 2 ;;
        --) shift; break ;;
        -*) fail "$usage" ;;
        *) break ;;
    esac
done
(( $# )) || fail "$usage"
(( EUID == 0 )) || fail 'Run as root on the authorized target host.'
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || fail 'This package requires Linux x86_64.'

account=roadmapper-agent
service=$account.service
config=/etc/roadmapper-agent
payload=/opt/roadmapper-agent
spool=/var/lib/roadmapper-agent
workspace_root=/srv/roadmapper-workspaces
unit=/etc/systemd/system/$service
dropin=$unit.d
lock=/run/lock/roadmapper-agent-install
package_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
[[ -f $package_dir/roadmapper-agent && -x $package_dir/roadmapper-agent &&
    -f $package_dir/roadmapper-agent.service ]] || fail 'Extract the complete verified package and run its installer.'

workspaces=()
for workspace; do
    [[ $workspace =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$ ]] || fail 'Use simple workspace names, for example project-b.'
    path=$workspace_root/$workspace
    for existing in "${workspaces[@]}"; do
        [[ $existing != "$path" ]] || fail 'List each workspace once.'
    done
    workspaces+=("$path")
done

mkdir -m 0700 -- "$lock" || fail 'Cannot acquire the installation lock in /run/lock.'
created=()
group_created=no
user_created=no
activation_started=no
complete=no
cleanup() {
    local status=$?
    set +e
    if [[ $complete == no ]]; then
        printf 'Roadmapper Agent: installation stopped.\n' >&2
        if [[ $activation_started == yes ]] && ! systemctl disable --now "$service"; then
            printf 'Roadmapper Agent: could not stop/disable the service. Inspect the new installation before retrying.\n' >&2
            rmdir -- "$lock"
            return "$status"
        fi
        if (( ${#created[@]} )); then rm -rf -- "${created[@]}"; fi
        if [[ $user_created == yes ]]; then userdel "$account"; fi
        if [[ $group_created == yes ]] && getent group "$account" >/dev/null; then groupdel "$account"; fi
        if [[ $activation_started == yes ]]; then systemctl daemon-reload; fi
    fi
    rmdir -- "$lock"
    return "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

unit_paths=$(systemd-analyze unit-paths) || fail 'Cannot determine the systemd unit paths.'
while IFS= read -r path; do
    for occupied in "$path/$service" "$path/$service.d" "$path/"*.{wants,requires,upholds}"/$service"; do
        [[ ! -e $occupied && ! -L $occupied ]] || fail "An existing systemd file occupies $occupied."
    done
done <<< "$unit_paths"
state=$(systemctl show --property=LoadState --value "$service") || fail 'Cannot query the systemd manager.'
[[ $state == not-found ]] || fail "The systemd manager already knows $service ($state)."
for path in "$config" "$payload" "$spool" "/var/lib/private/$account" "$workspace_root" "$unit" "$dropin"; do
    [[ ! -e $path && ! -L $path ]] || fail "An existing file or directory occupies $path."
done
if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null; then
    fail "The service user or group $account already exists."
fi

if [[ -n $ca_file ]]; then
    [[ -f $ca_file && $(stat -Lc '%s' -- "$ca_file") -le 65536 ]] &&
        openssl x509 -in "$ca_file" -noout >/dev/null 2>&1 || fail 'Provide a readable trusted PEM CA file (up to 64 KiB).'
fi

validate_field() {
    local error= port
    case "$1" in
        origin)
            local pattern='^https://([a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(:([0-9]{1,5}))?/?$'
            if [[ $origin =~ $pattern ]]; then
                port=${BASH_REMATCH[3]}
                [[ -z $port ]] || (( 10#$port >= 1 && 10#$port <= 65535 )) ||
                    error='The HTTPS port must be between 1 and 65535.'
            else
                error='Provide an HTTPS origin without a path, query, fragment or credentials.'
            fi
            ;;
        agent_id)
            [[ $agent_id =~ ^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$ ]] ||
                error='Provide the provisioned agent UUID.'
            ;;
        install_token)
            [[ $install_token =~ ^[a-f0-9]{64}$ ]] ||
                error='The agent token must contain 64 lowercase hexadecimal digits.'
            ;;
    esac
    [[ -z $error ]] && return 0
    printf 'Roadmapper Agent: %s\n' "$error" >&2
    return 1
}

unset install_token values input_contents value
if [[ -n $input_file ]]; then
    [[ -f $input_file && ! -L $input_file ]] || fail 'Use a regular root-private input file.'
    exec {input_fd}<"$input_file"
    metadata=$(stat -Lc '%u:%a:%s' "/proc/$$/fd/$input_fd") || fail 'Cannot inspect the input file.'
    [[ $metadata =~ ^0:(400|600):[0-9]{1,3}$ ]] || fail 'The input file must be root-owned, mode 0400 or 0600, and under 1000 bytes.'
    if IFS= read -r -d '' -u "$input_fd" input_contents; then
        fail 'The input file must contain only text.'
    fi
    exec {input_fd}<&-
    mapfile -n 4 -t values <<< "${input_contents%$'\n'}"
    unset input_contents
    [[ ${#values[@]} == 3 ]] || fail 'The input file must contain exactly three lines: HTTPS origin, UUID and token.'
    origin=${values[0]} agent_id=${values[1]} install_token=${values[2]}
    unset values
    for field in origin agent_id install_token; do
        validate_field "$field" || exit 1
    done
else
    [[ -t 0 ]] || fail 'Use a terminal or supply --input-file.'
    for field in origin agent_id install_token; do
        case "$field" in
            origin) prompt='HTTPS origin: ' ;;
            agent_id) prompt='Agent UUID: ' ;;
            install_token) prompt='Agent token: ' ;;
        esac
        while true; do
            IFS= read -r -p "$prompt" value || fail 'Input cancelled.'
            # Trim pasted edge whitespace and CR, keeping internal characters for validation.
            edge_whitespace=$' \t\r'
            value=${value#"${value%%[!$edge_whitespace]*}"}
            printf -v "$field" '%s' "${value%"${value##*[!$edge_whitespace]}"}"
            unset value
            validate_field "$field" && break
        done
    done
fi
unset BASH_REMATCH

make_directory() {
    mkdir -m "$1" -- "$2"
    created+=("$2")
}
agent_version=$("$package_dir/roadmapper-agent" -version)
[[ $agent_version =~ ^[0-9][a-zA-Z0-9.+-]{0,63}$ ]] || fail 'Invalid agent package version.'

groupadd --system "$account"
group_created=yes
useradd --system --no-create-home --no-log-init --gid "$account" --home-dir "$spool" --shell /usr/sbin/nologin "$account"
user_created=yes

make_directory 0750 "$config"
chgrp "$account" "$config"
make_directory 0755 "$payload"
# The service user must be able to traverse every release directory.
mkdir -m 0755 "$payload/releases" "$payload/releases/$agent_version" "$payload/releases/$agent_version/bin"
install -m 0755 "$package_dir/roadmapper-agent" "$payload/releases/$agent_version/bin/roadmapper-agent"
ln -sT "releases/$agent_version" "$payload/current"
make_directory 0700 "$spool"
chown "$account:$account" "$spool"
make_directory 0750 "$workspace_root"
chgrp "$account" "$workspace_root"
install -d -o "$account" -g "$account" -m 0700 "${workspaces[@]}"

set -o noclobber
printf '%s\n' "$install_token" > "$config/agent-token"
unset install_token
ca_config=
if [[ -n $ca_file ]]; then
    install -m 0644 "$ca_file" "$config/ca.pem"
    ca_config=$config/ca.pem
fi
cat > "$config/agent.json" <<JSON
{
  "origin": "$origin",
  "agent_id": "${agent_id,,}",
  "token_file": "/run/credentials/$service/agent-token",
  "ca_file": "$ca_config",
  "spool_directory": "$spool",
  "workspace_root": "$workspace_root"
}
JSON
chgrp "$account" "$config/agent.json"
chmod 0640 "$config/agent.json"

make_directory 0755 "$dropin"
cat > "$dropin/30-workspaces.conf" <<UNIT
[Service]
DynamicUser=no
User=$account
Group=$account
StateDirectory=roadmapper-agent
StateDirectoryMode=0700
Environment=PATH=/usr/local/bin:/usr/bin:/bin
RestrictAddressFamilies=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
UNIT
printf 'ReadWritePaths=%s\n' "${workspaces[@]}" >> "$dropin/30-workspaces.conf"
chmod 0644 "$dropin/30-workspaces.conf"
: > "$unit"
created+=("$unit")
cat "$package_dir/roadmapper-agent.service" >> "$unit"
chmod 0644 "$unit"

systemd-analyze --man=no verify "$unit"
activation_started=yes
systemctl daemon-reload
systemctl enable --now "$service"
complete=yes
printf 'Roadmapper Agent installed. Check its journal and the heartbeat in the central Agents view.\n'
